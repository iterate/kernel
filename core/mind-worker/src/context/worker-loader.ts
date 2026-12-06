// `LOADER.get(id, getCode)` runs `getCode` only when no isolate is warm under `id`, and "if anything
// about the content changes, you must use a new ID" (developers.cloudflare.com/dynamic-workers). So a
// source is its modules (keyed by content hash) or an expression that produces them, which must
// name a `cacheKey`: hashing the expression would be the stale-code trap.
import { env, exports, tracing, waitUntil } from "cloudflare:workers";
import {
  contentHashOfWorkerModules,
  isWorkerModules,
  sha256Hex,
  type PrepareConfinedWorkerOptions,
  type WorkerModules,
} from "core-itx";
import { normalizedItxExpression } from "iterate/expression";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { failureKind, ONCE_NOW, retryPlatformFailures } from "iterate/platform-retry";
import { z } from "zod";
import PLATFORM_MODULES from "../generated/platform-modules.js";
import {
  enteredThroughPlatform,
  loaderModules,
  LOADED_WORKER_MODULE,
  type ModuleMap,
  readPackage,
  resolveModules,
  type ResolutionCache,
  type ResolveOptions,
} from "iterate/publication-check";
import type { LoadedTailProps } from "./loaded-tail.ts";
import { SharedProductions } from "./shared-productions.ts";

// The expiry bounds a caller's key that does not keep "same key ⇒ same code".
const PRODUCED_MODULES_TTL_SECONDS = 24 * 60 * 60;
// Cloudflare's limit for one KV value
const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;
// Platform modules are named, not kept: the platform's code identity is in the key. `locks` is the
// SHA-256 of every module lock the resolution read. The value is sealed: its payload's SHA-256, a
// newline, then the payload.
const ResolvedMemo = z.object({
  mainModule: z.string(),
  modules: z.record(z.string(), z.union([z.string(), z.object({ wasm: z.string() })])),
  platformModules: z.array(z.string()),
  compatibilityFlags: z.array(z.string()).nullable(),
  locks: z.record(z.string(), z.string()),
});
type ResolvedWorker = Awaited<ReturnType<typeof resolveModules>>;
type StartedWorker = ReturnType<typeof enteredThroughPlatform>;
type ObtainedModules = {
  files: WorkerModules;
  keep?: (resolved: ResolvedWorker, named: () => Promise<boolean>) => Promise<void> | void;
  // A resolved memo of the files expires with them, so it never outlives what it was made from.
  expiresAt: number | undefined;
};
const KeptMetadata = z.object({ expiresAt: z.number() });
const aDayFromNow = () => Math.floor(Date.now() / 1000) + PRODUCED_MODULES_TTL_SECONDS;
type ProducedWorker = {
  worker: StartedWorker;
  modules: "resolved-memo" | "transformed";
  resolveMs: number;
};
// One production for a source in this isolate, whichever contexts ask (./shared-productions.ts):
// by the key of its resolved memo, so what is shared is what KV would have answered each of them.
// A production is the producer's call (under a second) and a resolve (under two): a caller that
// has waited half a minute waits on a request that ended. The size is in characters of code.
const productions = new SharedProductions<ProducedWorker>({
  waitMs: 30_000,
  keepMs: 90_000,
  keepSize: 8 * 1024 * 1024,
});
const sizeOfWorker = (worker: StartedWorker) =>
  Object.values(worker.modules).reduce(
    (size, module) => size + (typeof module === "string" ? module : module.wasm).length,
    0,
  );
// WORKAROUND, LOCAL WORKERD ONLY: local workerd keeps a named isolate whose `getCode` threw for the
// process's life, replaying the failure on every `LOADER.get(id)`; the edge runs `getCode` again.
// A producer that threw marks its id dead; the next attempt runs the producer outside the loader
// and loads under the next generation (`generationId`). One recovery at a time, kept beside the
// `itxEntrypoint` it was started for, so a new incarnation never waits on its predecessor's.
const loaderIdGenerations = new Map<
  string,
  {
    generation: number;
    dead: boolean;
    recovery?: { owner: object | undefined; modules: Promise<ProducedWorker> };
  }
>();

const contentShaByModules = new WeakMap<WorkerModules, string>();
async function contentShaOf(modules: WorkerModules): Promise<string> {
  const cached = contentShaByModules.get(modules);
  if (cached) return cached;
  const sha = await sha256Hex(JSON.stringify(modules));
  contentShaByModules.set(modules, sha);
  return sha;
}

// a Worker may not make random values in global scope
let retiredGenerationSalt: string | undefined;
// The Worker Loader shares an entry by id across the isolates of a machine (workerd#7485), so a
// generation past 0 carries this isolate's salt: a replay loads fresh code, not a sibling's failing
// entry. It grows identities with failures, never with requests.
function generationId(base: string, generation: number): string {
  if (!generation) return base;
  retiredGenerationSalt ||= crypto.randomUUID().slice(0, 8);
  return `${base}#${generation}.${retiredGenerationSalt}`;
}

const packageReadOf = new WeakSet<WorkerModules>();

// KV takes one write per key per second
const keepsInFlight = new Set<string>();

// `nodejs_als` carries a call's cause and ambient fetch egress; `allow_irrevocable_stub_storage`
// lets `Stateful` facets hold the `itx` loopback stub handed to `open(itx, root?)`.
const SDK_REQUIRED_COMPATIBILITY_FLAGS = ["nodejs_als", "allow_irrevocable_stub_storage"] as const;
// Node compat stays off by default: this compat date would turn v2 on, and it adds ~0.7 ms to every
// cold load. A declaring worker replaces this base with its own list.
const DEFAULT_BASE_COMPATIBILITY_FLAGS = ["no_nodejs_compat", "no_nodejs_compat_v2"] as const;

function applySdkCompatibilityFlags(declared: string[] | undefined, where: string): string[] {
  const base = declared || [...DEFAULT_BASE_COMPATIBILITY_FLAGS];
  for (const required of SDK_REQUIRED_COMPATIBILITY_FLAGS)
    if (base.includes(`no_${required}`))
      throw new Error(
        `${where}: compatibilityFlags must not disable "${required}", which the iterate SDK needs`,
      );
  return [...new Set([...base, ...SDK_REQUIRED_COMPATIBILITY_FLAGS])];
}

// Bump when a change here, in core/lib/src/publication-check/module-resolution.ts, or to sucrase
// or es-module-lexer, changes what a source produces or which files a resolution reads: memos are
// kept under this format.
const LOADED_CODE_FORMAT = 5;
// The hash is kept, never the hashing under way: a promise belongs to the request that made it
// (iterate/mind-identity-log `published`).
let platformIdentity: string | undefined;
// Never the deploy: a deploy that changes none of these keeps every loaded identity, so no facet
// restarts for it. The platform's modules (0.7 MB) go in as their content hash, which is made once
// and synchronously: a context's birth starts every facet at once in an isolate that may be new,
// and 250 hashings under way, each holding its own copy of the modules, exceed the isolate's memory.
const platformCodeIdentity = async () =>
  (platformIdentity ||= await sha256Hex(
    JSON.stringify([
      LOADED_CODE_FORMAT,
      COMPATIBILITY_DATE,
      SDK_REQUIRED_COMPATIBILITY_FLAGS,
      DEFAULT_BASE_COMPATIBILITY_FLAGS,
      contentHashOfWorkerModules(PLATFORM_MODULES.modules),
    ]),
  ));

// THE cacheKey IS A DOLLAR AMOUNT: Cloudflare bills every distinct `LOADER.get` id as a Dynamic Worker
// per day, and a new id is a cold build. Key components must be low-cardinality: never a nonce,
// timestamp, request id, deploy or offset, but for one bounded by failures (`generationId`). The
// deploy needs no place in the key: the Worker Loader keeps no isolate across its parent's deploy.
export async function prepareConfinedWorker(
  opts: PrepareConfinedWorkerOptions,
): Promise<{
  loaderId: string;
  load: () => WorkerStub;
  keep: () => Promise<{ modules: ProducedWorker["modules"]; ms: number; shared?: true }>;
  retire: () => void;
}> {
  const { where, source, cacheKey, mainModule } = opts;
  const requireFiles = (files: unknown): WorkerModules => {
    if (!isWorkerModules(files)) throw new Error(`${where}: a source is its files, path → code`);
    return files;
  };
  // Tagged, so no cacheKey takes the id a module identity names. A caller-chosen `cacheKey`
  // (not platform-vouched) stays scoped to `[iterateContextName, cacheKey]` as JSON (never a
  // `:`-joined string, since a context path may contain `:`) so a jailed context cannot plant
  // code under a key another context later runs. But for a producer that is a call of the
  // published config (`keyScope`): the files are what the mind's own code answers that call,
  // whichever context asks, so every context that asks it under one key shares one id.
  const named = opts.moduleIdentity
    ? `module:${opts.moduleIdentity}`
    : cacheKey
      ? opts.vouched
        ? `key:${cacheKey}`
        : opts.keyScope
          ? `pkey:${JSON.stringify([opts.keyScope, cacheKey])}`
          : `ckey:${JSON.stringify([opts.iterateContextName, cacheKey])}`
      : undefined;
  let sourceVersion: string;
  let getModules: () => Promise<ObtainedModules> | ObtainedModules;
  let sourceKey: () => Promise<string>;
  let keepCopyOnMemoHit: (() => void) | undefined;
  if (isWorkerModules(source)) {
    const modules = requireFiles(source);
    // refused where it is handed in, not late in a cold load
    if (!packageReadOf.has(modules)) {
      readPackage(modules, where, mainModule);
      packageReadOf.add(modules);
    }
    const sha = named ? undefined : await contentShaOf(modules);
    sourceVersion = named || `content:${sha}`;
    getModules = () => ({ files: modules, expiresAt: aDayFromNow() });
    sourceKey = async () => `content:${sha ?? (await contentShaOf(modules))}`;
  } else {
    if (!named)
      throw new Error(
        `${where}: a source EXPRESSION needs a cacheKey (a build id, a commit) — the producer runs only when no isolate is warm under it and no answer of its is kept (a day), so the key must change whenever the code does`,
      );
    sourceVersion = named;
    // A producer's modules are kept in KV under what names the code, so a cold isolate does not wake
    // the producing context. Under a module identity only the files its graph read are kept, and only
    // when the graph this load resolved is it. A caller's key keeps every file: the key is its promise.
    const kept = opts.moduleIdentity ? opts.kept : undefined;
    const keepCopy = (kvKey: string, files: WorkerModules, isNamed: () => Promise<boolean>) => {
      if (!kept) return;
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (await isNamed()) kept.keep(kvKey, files);
      })().catch(moduleCacheFailed(opts, "put"));
    };
    // An answer the producer gave before its build landed must reach the next recovery, not be read
    // back for a day.
    const loadable = (files: unknown): files is WorkerModules => {
      if (!isWorkerModules(files)) return false;
      try {
        readPackage(files, where, mainModule);
        return true;
      } catch {
        return false;
      }
    };
    const keep = (
      kvKey: string,
      files: WorkerModules,
      named: () => Promise<boolean>,
      expiresAt: number,
    ) =>
      keepInKv(
        opts,
        kvKey,
        async () => ((await named()) ? JSON.stringify(files) : undefined),
        expiresAt,
      );
    const producer = normalizedItxExpression(source);
    let producedKey: Promise<string> | undefined;
    sourceKey = () =>
      (producedKey ||= opts.moduleIdentity
        ? keptModulesKey(opts.moduleIdentity, mainModule)
        : sha256Hex(
            JSON.stringify([
              opts.vouched || opts.keyScope ? "" : opts.iterateContextName,
              named,
              producer,
            ]),
          ).then((hash) => `produced-modules-2/${hash}`));
    getModules = async () => {
      const kvKey = await sourceKey();
      const own = kept?.get(kvKey);
      if (loadable(own)) return { files: own, expiresAt: aDayFromNow() };
      const stored = await env.MIND_KV.getWithMetadata(kvKey, "json").catch(
        moduleCacheFailed(opts, "get"),
      );
      if (stored && loadable(stored.value)) {
        const files = stored.value;
        return {
          files,
          expiresAt: KeptMetadata.safeParse(stored.metadata).data?.expiresAt,
          keep: () => keepCopy(kvKey, files, async () => true),
        };
      }
      console.info({
        event: "worker-loader.produced",
        name: opts.iterateContextName,
        where,
        source: named,
      });
      // The producer is a read the cacheKey names, so running it twice is running it once.
      const produced = await retryPlatformFailures(() => opts.invoke(producer), {
        area: "worker-loader",
        schedule: ONCE_NOW,
        idempotent: true,
        kind: failureKind,
        describe: () => ({ name: opts.iterateContextName, where }),
      });
      // a copy: what is kept is what the producer answered now, whatever it does with its map after
      const files = {
        ...requireFiles(
          typeof produced === "string"
            ? { "package.json": '{"main":"worker.js"}', "worker.js": produced }
            : produced,
        ),
      };
      const expiresAt = aDayFromNow();
      if (!loadable(files)) return { files, expiresAt };
      return {
        files,
        expiresAt,
        keep: (resolved, isNamed) => {
          const keptFiles = opts.moduleIdentity ? resolved.files : files;
          keepCopy(kvKey, keptFiles, isNamed);
          return keep(kvKey, keptFiles, isNamed, expiresAt);
        },
      };
    };
    keepCopyOnMemoHit = () => {
      if (!kept) return;
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const kvKey = await sourceKey();
        if (kept.get(kvKey)) return;
        const stored = await env.MIND_KV.get(kvKey, "json");
        if (loadable(stored)) kept.keep(kvKey, stored);
      })().catch(moduleCacheFailed(opts, "get"));
    };
  }
  // Content-addressed across the whole mind: `env` is `{}` and `globalOutbound` is `null`, so
  // one Dynamic Worker serves both stateless and stateful hosts for every context that runs this
  // code. (Unvouched caller-chosen `cacheKey`s include `iterateContextName` inside `sourceVersion`.)
  const loaderIdBase = JSON.stringify([
    await platformCodeIdentity(),
    sourceVersion,
    ...(mainModule ? [mainModule] : []),
  ]);
  const state = loaderIdGenerations.get(loaderIdBase) ?? { generation: 0, dead: false };
  let { generation } = state;
  // A failure here, in the recovery below, comes before `load()` opens a new generation, so a failure
  // that persists mints no billed identity per retry. The resolved memo comes first: `getCode` runs
  // on a Durable Object's one thread, and resolving is 170–700 ms of synchronous CPU.
  // `writes`: the KV writes of a production that this call made, never another request's
  const produce = async (writes?: (written: Promise<unknown>) => void): Promise<ProducedWorker> => {
    const { value, shared, tookOver } = await productions.get(
      await resolvedMemoKey(await sourceKey(), mainModule),
      async () => {
        const { isNamed, written, ...value } = await produceAlone();
        writes?.(written);
        // only the code that is named is kept, as in KV
        const size = async () =>
          !isNamed || (await isNamed()) ? sizeOfWorker(value.worker) : undefined;
        return { value, size };
      },
    );
    if (shared)
      console.info({
        event: "worker-loader.production-shared",
        name: opts.iterateContextName,
        where,
        source: sourceVersion,
      });
    // a production of this isolate was late or failed, and this caller made the code in its place
    if (tookOver)
      console.warn({
        event: "worker-loader.production-taken-over",
        name: opts.iterateContextName,
        where,
        source: sourceVersion,
        ...tookOver,
      });
    return value;
  };
  const produceAlone = async (): Promise<
    ProducedWorker & { isNamed?: () => Promise<boolean>; written: Promise<unknown> }
  > => {
    const memoKey = resolvedMemoKey(await sourceKey(), mainModule);
    let started = Date.now();
    const remembered = await readResolvedMemo(opts, await memoKey);
    if (remembered) {
      keepCopyOnMemoHit?.();
      return {
        worker: remembered,
        modules: "resolved-memo",
        resolveMs: Date.now() - started,
        written: Promise.resolve(),
      };
    }
    const { files, keep, expiresAt } = await getModules();
    const { store, locks, wroteLock } = lockReadingStore();
    started = Date.now();
    const resolved = await resolveModules(files, {
      ...resolveOptions(where, mainModule),
      store,
    });
    const worker = enteredThroughPlatform(resolved, PLATFORM_MODULES);
    const resolveMs = Date.now() - started;
    let namedCheck: Promise<boolean> | undefined;
    const isNamed = () => (namedCheck ||= isTheNamedCode(resolved).catch(() => false));
    const writes = [keep?.(resolved, isNamed)];
    // owned here before the write's turn: the loader has `worker`'s objects
    const snapshot = { ...worker, modules: { ...worker.modules } };
    if (!wroteLock() && expiresAt !== undefined)
      writes.push(
        keepInKv(
          opts,
          await memoKey,
          async () => ((await isNamed()) ? sealedMemo(snapshot, locks) : undefined),
          expiresAt,
        ),
      );
    return { worker, modules: "transformed", resolveMs, isNamed, written: Promise.all(writes) };
  };
  const isTheNamedCode = async (resolved: ResolvedWorker): Promise<boolean> => {
    if (!opts.moduleIdentity || isWorkerModules(source)) return true;
    const identity = await identityOfResolved(resolved);
    if (identity === opts.moduleIdentity) return true;
    console.warn({
      event: "worker-loader.module-identity-mismatch",
      name: opts.iterateContextName,
      where,
      mainModule,
      expected: opts.moduleIdentity,
      produced: identity,
    });
    return false;
  };
  let workerForCode = produce;
  if (state.dead) {
    let recovery =
      state.recovery && state.recovery.owner === opts.recoveryOwner
        ? state.recovery.modules
        : undefined;
    if (!recovery) {
      const deadGeneration = generation;
      const started = Promise.resolve().then(() => produce());
      recovery = started;
      loaderIdGenerations.set(loaderIdBase, {
        generation,
        dead: true,
        recovery: { owner: opts.recoveryOwner, modules: started },
      });
      const settle = (next: { generation: number; dead: boolean }) => {
        if (loaderIdGenerations.get(loaderIdBase)?.recovery?.modules === started)
          loaderIdGenerations.set(loaderIdBase, next);
      };
      started.then(
        () => settle({ generation: deadGeneration + 1, dead: false }),
        () => settle({ generation: deadGeneration, dead: true }), // the next caller tries again
      );
    }
    const resolved = await recovery;
    generation += 1;
    workerForCode = async () => resolved;
  }
  const loaderId = generationId(loaderIdBase, generation);
  const load = () =>
    env.LOADER.get(loaderId, () => getCodeSpan(where, async (span) => {
      let resolved: ProducedWorker;
      try {
        resolved = await workerForCode();
      } catch (error) {
        loaderIdGenerations.set(loaderIdBase, { generation, dead: true });
        throw error;
      }
      span?.setAttributes({ modules: resolved.modules, resolveMs: resolved.resolveMs });
      // `resolveMs` is by the Workers clock, which moves with I/O
      console.info({
        event: "worker-loader.built",
        name: opts.iterateContextName,
        where,
        loaderId,
        modules: resolved.modules,
        resolveMs: resolved.resolveMs,
      });
      const { worker } = resolved;
      return {
        // No CPU limit: trusted clients. The platform bounds a DO to 10 distinct dynamic workers
        // with in-flight requests.
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: applySdkCompatibilityFlags(worker.compatibilityFlags, opts.where),
        // the default 10,000 ends a voice call, one append per speaker frame, after ~17 minutes
        limits: { subRequests: 1_000_000 },
        mainModule: worker.mainModule,
        modules: loaderModules(worker.modules),
        env: {},
        globalOutbound: null,
        tails: [loadedTail({ where, loaderId, loadedBy: opts.iterateContextName })],
      };
    }));
  return {
    loaderId,
    load,
    // What a load of this code would write to KV, written with no load: the next load in any
    // isolate reads it (a commit's keep, before a person's first page).
    // A production that another caller made, or a write that another caller has in flight, is
    // not waited on: its request may end first, and the other caller does the work.
    keep: async () => {
      const started = Date.now();
      let written: Promise<unknown> | undefined;
      const { modules } = await produce((own) => (written = own));
      await written;
      return { modules, ms: Date.now() - started, ...(!written && { shared: true as const }) };
    },
    retire: () => {
      // a late retire never sends a recovered n+1 back to the dead n
      const current = loaderIdGenerations.get(loaderIdBase) ?? { generation: 0, dead: false };
      if (current.generation === generation && !current.dead)
        loaderIdGenerations.set(loaderIdBase, { generation, dead: true });
    },
  };
}

// A span for each `getCode`, which the loader runs only where no isolate holds the code: its
// children are the module cache's reads and the producer's call. Names and numbers only.
function getCodeSpan<T>(where: string, code: (span: Span | undefined) => Promise<T>): Promise<T> {
  if (!tracing?.enterSpan) return code(undefined);
  return tracing.enterSpan("worker-loader.getCode", (span) => {
    span.setAttribute("where", where.slice(0, 80));
    return code(span);
  });
}

// `exports` is typed from the main module (../worker.ts), which imports this file
const loadedTail = (props: LoadedTailProps) =>
  (exports as unknown as { LoadedWorkerTail(options: { props: LoadedTailProps }): Fetcher })
    .LoadedWorkerTail({ props });

const moduleCacheFailed =
  (opts: Pick<PrepareConfinedWorkerOptions, "iterateContextName" | "where">, action: "get" | "put") =>
  (error: unknown) => {
    console.warn({
      event: "worker-loader.platform-failure-module-cache",
      action,
      name: opts.iterateContextName,
      where: opts.where,
      message: error instanceof Error ? error.message : String(error),
    });
  };

// Not awaited by the load: a whole tree's write lasts as long as a cold build. `expiresAt` is also
// written as the metadata, so a memo made from it can expire with it.
function keepInKv(
  opts: Pick<PrepareConfinedWorkerOptions, "iterateContextName" | "where">,
  kvKey: string,
  make: () => Promise<string | undefined>,
  expiresAt: number,
): Promise<void> {
  // KV refuses an expiry under a minute away: so little of the day left is not worth a write
  if (expiresAt < Date.now() / 1000 + 60 || keepsInFlight.has(kvKey)) return Promise.resolve();
  keepsInFlight.add(kvKey);
  const kept = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await putKept(opts, kvKey, make, expiresAt);
  })().finally(() => keepsInFlight.delete(kvKey));
  // a throw from `waitUntil` (no invocation to hold) must not fail the load
  try {
    waitUntil(kept);
  } catch {
    void kept;
  }
  return kept;
}

// Never throws: a failed write is logged, and a load that finds nothing calls its producer.
async function putKept(
  opts: Pick<PrepareConfinedWorkerOptions, "iterateContextName" | "where">,
  kvKey: string,
  make: () => Promise<string | undefined>,
  expiresAt: number,
): Promise<void> {
  try {
    const value = await make();
    if (!value) return;
    const bytes = new TextEncoder().encode(value).byteLength;
    if (bytes > KV_VALUE_MAX_BYTES) {
      console.info({
        event: "worker-loader.module-cache-too-large",
        name: opts.iterateContextName,
        where: opts.where,
        key: kvKey.slice(0, kvKey.indexOf("/")),
        bytes,
      });
      return;
    }
    // the work above may have taken the expiry under KV's minute
    if (expiresAt < Date.now() / 1000 + 60) return;
    await env.MIND_KV.put(kvKey, value, {
      expiration: expiresAt,
      metadata: { expiresAt } satisfies z.infer<typeof KeptMetadata>,
    });
  } catch (error) {
    // another isolate kept it within the second
    if (/KV PUT failed: 429\b/.test(error instanceof Error ? error.message : String(error)))
      console.info({
        event: "worker-loader.module-cache-kept-elsewhere",
        name: opts.iterateContextName,
        where: opts.where,
      });
    else moduleCacheFailed(opts, "put")(error);
  }
}

// Where a load under a module identity keeps the files its graph read, and looks for them first.
const keptModulesKey = async (moduleIdentity: string, mainModule: string | undefined) =>
  `produced-modules-2/${await sha256Hex(
    JSON.stringify([LOADED_CODE_FORMAT, `module:${moduleIdentity}`, mainModule]),
  )}`;

// A resolution's store: `locks` is every module lock that it read. A resolution that wrote a lock
// keeps no memo: the next one reads what KV kept.
function lockReadingStore() {
  const locks = new Map<string, string>();
  let wrote = false;
  const store = {
    get: async (key: string) => {
      const value = await env.MIND_KV.get(key);
      if (value) locks.set(key, value);
      return value;
    },
    put: (key: string, value: string) => {
      wrote = true;
      return env.MIND_KV.put(key, value);
    },
  };
  return { store, locks, wroteLock: () => wrote };
}

async function sealedMemo(worker: StartedWorker, locks: Map<string, string>): Promise<string> {
  const lockHashes: Record<string, string> = {};
  for (const [key, value] of locks) lockHashes[key] = await sha256Hex(value);
  // a source file under a platform module's name keeps its own text
  const isPlatformCopy = ([name, code]: [string, ModuleMap[string]]) =>
    Object.hasOwn(PLATFORM_MODULES.modules, name) && PLATFORM_MODULES.modules[name] === code;
  const entries = Object.entries(worker.modules);
  const payload = JSON.stringify({
    mainModule: worker.mainModule,
    modules: Object.fromEntries(entries.filter((entry) => !isPlatformCopy(entry))),
    platformModules: entries.filter(isPlatformCopy).map(([name]) => name),
    compatibilityFlags: worker.compatibilityFlags ? [...worker.compatibilityFlags] : null,
    locks: lockHashes,
  } satisfies z.infer<typeof ResolvedMemo>);
  return `${await sha256Hex(payload)}\n${payload}`;
}

// a change to `ResolvedMemo` is a new prefix
async function resolvedMemoKey(source: string, mainModule: string | undefined): Promise<string> {
  // null: the esm origin's place, kept so the key is as stored
  return `resolved-modules-2/${await sha256Hex(
    JSON.stringify([await platformCodeIdentity(), null, source, mainModule || null]),
  )}`;
}

async function readResolvedMemo(
  opts: Pick<PrepareConfinedWorkerOptions, "iterateContextName" | "where">,
  kvKey: string,
): Promise<StartedWorker | undefined> {
  const text = await env.MIND_KV.get(kvKey).catch(moduleCacheFailed(opts, "get"));
  if (typeof text !== "string") return undefined;
  const rejected = (reason: "integrity" | "shape" | "lock") => {
    console.info({
      event: "worker-loader.resolved-memo-rejected",
      name: opts.iterateContextName,
      where: opts.where,
      reason,
    });
    return undefined;
  };
  const seal = text.indexOf("\n");
  const payload = text.slice(seal + 1);
  if (seal !== 64 || (await sha256Hex(payload)) !== text.slice(0, seal))
    return rejected("integrity");
  let stored: unknown;
  try {
    stored = JSON.parse(payload);
  } catch {
    return rejected("shape");
  }
  const memo = ResolvedMemo.safeParse(stored);
  if (
    !memo.success ||
    !Object.hasOwn(memo.data.modules, memo.data.mainModule) ||
    !memo.data.platformModules.every((name) => Object.hasOwn(PLATFORM_MODULES.modules, name)) ||
    !(
      memo.data.platformModules.includes(LOADED_WORKER_MODULE) ||
      Object.hasOwn(memo.data.modules, LOADED_WORKER_MODULE)
    )
  )
    return rejected("shape");
  const { mainModule, modules, platformModules, compatibilityFlags, locks } = memo.data;
  const current = await Promise.all(
    Object.entries(locks).map(async ([key, hash]) => {
      const value = await env.MIND_KV.get(key).catch(moduleCacheFailed(opts, "get"));
      return typeof value === "string" && (await sha256Hex(value)) === hash;
    }),
  );
  if (!current.every(Boolean)) return rejected("lock");
  for (const name of platformModules) modules[name] = PLATFORM_MODULES.modules[name]!;
  return { mainModule, modules, compatibilityFlags: compatibilityFlags || undefined };
}

function resolveOptions(
  where: string,
  mainModule: string | undefined,
  cache?: ResolutionCache,
): ResolveOptions {
  return {
    platform: PLATFORM_MODULES,
    store: env.MIND_KV,
    // workerd refuses `fetch` called as another object's method ("Illegal invocation")
    fetch: (input, init) => fetch(input, init),
    where,
    mainModule,
    cache,
  };
}

// What the loader loads with `mainModule` as the main module, less this build's platform packages:
// a facet whose class lives there keeps running across a commit that changes only the rest.
export async function moduleIdentityOf(
  files: WorkerModules,
  mainModule: string,
  where: string,
  cache?: ResolutionCache,
): Promise<string> {
  return identityOfResolved(await resolveModules(files, resolveOptions(where, mainModule, cache)));
}

// The publisher keeps the graph of each of `mainModules` where a load under its identity reads it,
// so the loads that follow a publication find it and do not each call the producer, which reads
// the whole tree through `/`. One module after another: each graph is megabytes as JSON. The
// writes are awaited in the caller's own call: no other request waits on them. It never throws: a
// resolve or a write that fails is logged, the publication goes on, and a load calls its producer.
//
// The resolved memo is kept with the files, under the key that such a load reads first
// (`produce`). With the files alone, each isolate that loaded the new code first transpiled the
// graph itself, on its own thread, until one of them had written the memo: 17 to 33 isolates in
// the 10 s after each publication on 30 Nov 2026, 81 to 1,798 ms each. A resolution that wrote a
// lock keeps no memo, as a load's.
//
// Each of the two is not written again while KV holds its own key for half a day more: most
// commits change few identities.
export async function keepModulesOfIdentity(
  files: WorkerModules,
  mainModules: string[],
  whereOf: (mainModule: string) => string,
  cache?: ResolutionCache,
): Promise<void> {
  const kept = (async () => {
    for (const mainModule of mainModules) {
      // owner "/": the mind's root context publishes
      const publisher = { iterateContextName: "/", where: whereOf(mainModule) };
      try {
        const { store, locks, wroteLock } = lockReadingStore();
        const resolved = await resolveModules(files, {
          ...resolveOptions(publisher.where, mainModule, cache),
          store,
        });
        const kvKey = await keptModulesKey(await identityOfResolved(resolved), mainModule);
        const expiresAt = aDayFromNow();
        if (!(await isKeptForLong(kvKey)))
          await putKept(publisher, kvKey, async () => JSON.stringify(resolved.files), expiresAt);
        if (wroteLock()) continue;
        const memoKey = await resolvedMemoKey(kvKey, mainModule);
        if (await isKeptForLong(memoKey)) continue;
        const worker = enteredThroughPlatform(resolved, PLATFORM_MODULES);
        await putKept(publisher, memoKey, () => sealedMemo(worker, locks), expiresAt);
      } catch (error) {
        moduleCacheFailed(publisher, "put")(error);
      }
    }
  })();
  // A publication never waits on the cache for long: after ten seconds it goes on, the writes
  // go on behind it, and the loads that come first call their producer.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), 10_000);
  });
  if ((await Promise.race([kept, late]).finally(() => clearTimeout(timer))) === "late")
    console.warn({
      event: "worker-loader.module-cache-keep-deadline",
      name: "/",
      where: mainModules.map(whereOf).join(", "),
      waitedMs: 10_000,
    });
}

// Whether KV holds `kvKey` for at least half its day more, read from the key's own expiry: the
// value is not read. A list that fails, or that has not seen the key yet, answers no, and the
// graph is written.
async function isKeptForLong(kvKey: string): Promise<boolean> {
  try {
    const { keys } = await env.MIND_KV.list({ prefix: kvKey, limit: 1 });
    const expiration = keys[0]?.name === kvKey ? keys[0].expiration : undefined;
    return !!expiration && expiration > Date.now() / 1000 + PRODUCED_MODULES_TTL_SECONDS / 2;
  } catch {
    return false;
  }
}

// THE RESOLVED MEMO OF FILES THAT A LOAD WILL HAND IN AS ITS SOURCE, kept before that load: the
// load then reads the memo and resolves nothing (`produce`). A publication's probe is such a load,
// in `/`: the publisher resolves the probe's graph where it resolves the rest (mind/resolution.ts),
// and `/` transpiles no file. The key is the one that `prepareConfinedWorker` reads for the same
// files in the same order. It never throws: with no memo, the load resolves the files itself.
export async function keepResolvedMemoOf(
  files: WorkerModules,
  mainModule: string,
  where: string,
  cache?: ResolutionCache,
): Promise<void> {
  const publisher = { iterateContextName: "/", where };
  try {
    const { store, locks, wroteLock } = lockReadingStore();
    const resolved = await resolveModules(files, {
      ...resolveOptions(where, mainModule, cache),
      store,
    });
    if (wroteLock()) return;
    const worker = enteredThroughPlatform(resolved, PLATFORM_MODULES);
    const source = `content:${await sha256Hex(JSON.stringify(files))}`;
    const kvKey = await resolvedMemoKey(source, mainModule);
    await putKept(publisher, kvKey, () => sealedMemo(worker, locks), aDayFromNow());
  } catch (error) {
    moduleCacheFailed(publisher, "put")(error);
  }
}

function identityOfResolved(resolved: ResolvedWorker): Promise<string> {
  const graph = Object.entries(resolved.modules)
    .filter(([name]) => !Object.hasOwn(PLATFORM_MODULES.modules, name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(
    JSON.stringify([resolved.mainModule, graph, resolved.compatibilityFlags || null]),
  );
}
