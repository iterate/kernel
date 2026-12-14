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
  isMatchingModuleIdentity,
  loaderModules,
  LOADED_WORKER_MODULE,
  moduleIdentityOfResolved,
  type ModuleMap,
  platformWithoutEntries,
  readPackage,
  resolveModules,
  type ResolutionCache,
  type ResolveOptions,
} from "iterate/publication-check";

const PREVIOUS_PLATFORM_MODULES = [
  platformWithoutEntries(PLATFORM_MODULES, [
    "capnweb",
    "iterate/secret-placeholder",
    "@modelcontextprotocol/client",
    "@modelcontextprotocol/client/ext/skills",
  ]),
];
import type { LoadedTailProps } from "./loaded-tail.ts";
import { CODE_PRODUCTIONS, SharedProductions } from "./shared-productions.ts";

const PRODUCED_MODULES_TTL_SECONDS = 24 * 60 * 60;
const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;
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
  expiresAt: number | undefined;
};
const KeptMetadata = z.object({ expiresAt: z.number() });
const aDayFromNow = () => Math.floor(Date.now() / 1000) + PRODUCED_MODULES_TTL_SECONDS;
type ProducedWorker = {
  worker: StartedWorker;
  modules: "resolved-memo" | "transformed";
  resolveMs: number;
};
const productions = new SharedProductions<ProducedWorker>(CODE_PRODUCTIONS);
const sizeOfWorker = (worker: StartedWorker) =>
  Object.values(worker.modules).reduce(
    (size, module) => size + (typeof module === "string" ? module : module.wasm).length,
    0,
  );
// WORKAROUND (local workerd): failed LOADER.get(id) stays poisoned, so advance generationId on failure.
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
// Salt past generation 0 because workerd shares LOADER entries across isolates (workerd#7485).
function generationId(base: string, generation: number): string {
  if (!generation) return base;
  retiredGenerationSalt ||= crypto.randomUUID().slice(0, 8);
  return `${base}#${generation}.${retiredGenerationSalt}`;
}

const hasDependencies = new WeakMap<WorkerModules, boolean>();

const keepsInFlight = new Set<string>();

// `nodejs_als` carries cause/egress; `allow_irrevocable_stub_storage` lets facets hold their `itx` stub.
const SDK_REQUIRED_COMPATIBILITY_FLAGS = ["nodejs_als", "allow_irrevocable_stub_storage"] as const;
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

const LOADED_CODE_FORMAT = 5;
let platformIdentity: string | undefined;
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
  let useKv = true;
  if (isWorkerModules(source)) {
    const modules = requireFiles(source);
    let external = hasDependencies.get(modules);
    if (external === undefined) {
      const { dependencies } = readPackage(modules, where, mainModule);
      external = Object.keys(dependencies).length > 0;
      hasDependencies.set(modules, external);
    }
    // Self-contained inline scripts resolve locally. Named and published entries can be prewarmed.
    useKv = !!named || !!mainModule || external;
    const sha = await contentShaOf(modules);
    sourceVersion = named ? `${named}/content:${sha}` : `content:${sha}`;
    getModules = () => ({ files: modules, expiresAt: aDayFromNow() });
    sourceKey = async () => `content:${sha}`;
  } else {
    if (!named)
      throw new Error(
        `${where}: a source EXPRESSION needs a cacheKey (a build id, a commit) — the producer runs only when no isolate is warm under it and no answer of its is kept (a day), so the key must change whenever the code does`,
      );
    const producer = normalizedItxExpression(source);
    // a published module's identity names its code; a key alone does not, so its producer joins it
    sourceVersion = opts.moduleIdentity ? named : `${named}/${JSON.stringify(producer)}`;
    const kept = opts.moduleIdentity ? opts.kept : undefined;
    const keepCopy = (kvKey: string, files: WorkerModules, isNamed: () => Promise<boolean>) => {
      if (!kept) return;
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (await isNamed()) kept.keep(kvKey, files);
      })().catch(moduleCacheFailed(opts, "put"));
    };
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
      const produced = await retryPlatformFailures(() => opts.invoke(producer), {
        area: "worker-loader",
        schedule: ONCE_NOW,
        idempotent: true,
        kind: failureKind,
        describe: () => ({ name: opts.iterateContextName, where }),
      });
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
  const loaderIdBase = JSON.stringify([
    await platformCodeIdentity(),
    sourceVersion,
    ...(mainModule ? [mainModule] : []),
  ]);
  const state = loaderIdGenerations.get(loaderIdBase) ?? { generation: 0, dead: false };
  let { generation } = state;
  const produce = async (writes?: (written: Promise<unknown>) => void): Promise<ProducedWorker> => {
    const memoKey = useKv ? await resolvedMemoKey(await sourceKey(), mainModule) : undefined;
    const { value, shared, tookOver } = await productions.get(
      memoKey ?? loaderIdBase,
      async () => {
        const { isNamed, written, ...value } = await produceAlone(memoKey);
        writes?.(written);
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
  const produceAlone = async (memoKey: string | undefined): Promise<
    ProducedWorker & { isNamed?: () => Promise<boolean>; written: Promise<unknown> }
  > => {
    let started = Date.now();
    const remembered = memoKey && (await readResolvedMemo(opts, memoKey));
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
    if (memoKey && !wroteLock() && expiresAt !== undefined) {
      const snapshot = { ...worker, modules: { ...worker.modules } };
      writes.push(
        keepInKv(
          opts,
          memoKey,
          async () => ((await isNamed()) ? sealedMemo(snapshot, locks) : undefined),
          expiresAt,
        ),
      );
    }
    return { worker, modules: "transformed", resolveMs, isNamed, written: Promise.all(writes) };
  };
  const isTheNamedCode = async (resolved: ResolvedWorker): Promise<boolean> => {
    if (!opts.moduleIdentity || isWorkerModules(source)) return true;
    const { match, produced } = await isMatchingModuleIdentity(opts.moduleIdentity, resolved, {
      resolveOptions: resolveOptions(where, mainModule),
      previousPlatforms: PREVIOUS_PLATFORM_MODULES,
    });
    if (match) return true;
    console.warn({
      event: "worker-loader.module-identity-mismatch",
      name: opts.iterateContextName,
      where,
      mainModule,
      expected: opts.moduleIdentity,
      produced,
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
    keep: async () => {
      const started = Date.now();
      let written: Promise<unknown> | undefined;
      const { modules } = await produce((own) => (written = own));
      await written;
      return { modules, ms: Date.now() - started, ...(!written && { shared: true as const }) };
    },
    retire: () => {
      const current = loaderIdGenerations.get(loaderIdBase) ?? { generation: 0, dead: false };
      if (current.generation === generation && !current.dead)
        loaderIdGenerations.set(loaderIdBase, { generation, dead: true });
    },
  };
}

function getCodeSpan<T>(where: string, code: (span: Span | undefined) => Promise<T>): Promise<T> {
  if (!tracing?.enterSpan) return code(undefined);
  return tracing.enterSpan("worker-loader.getCode", (span) => {
    span.setAttribute("where", where.slice(0, 80));
    return code(span);
  });
}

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

// Not awaited by the load; KV put runs in waitUntil so cold loads are not stalled.
function keepInKv(
  opts: Pick<PrepareConfinedWorkerOptions, "iterateContextName" | "where">,
  kvKey: string,
  make: () => Promise<string | undefined>,
  expiresAt: number,
): Promise<void> {
  if (expiresAt < Date.now() / 1000 + 60 || keepsInFlight.has(kvKey)) return Promise.resolve();
  keepsInFlight.add(kvKey);
  const kept = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await putKept(opts, kvKey, make, expiresAt);
  })().finally(() => keepsInFlight.delete(kvKey));
  try {
    waitUntil(kept);
  } catch {
    void kept;
  }
  return kept;
}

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
    if (expiresAt < Date.now() / 1000 + 60) return;
    await env.MIND_KV.put(kvKey, value, {
      expiration: expiresAt,
      metadata: { expiresAt } satisfies z.infer<typeof KeptMetadata>,
    });
  } catch (error) {
    if (/KV PUT failed: 429\b/.test(error instanceof Error ? error.message : String(error)))
      console.info({
        event: "worker-loader.module-cache-kept-elsewhere",
        name: opts.iterateContextName,
        where: opts.where,
      });
    else moduleCacheFailed(opts, "put")(error);
  }
}

const keptModulesKey = async (moduleIdentity: string, mainModule: string | undefined) =>
  `produced-modules-2/${await sha256Hex(
    JSON.stringify([LOADED_CODE_FORMAT, `module:${moduleIdentity}`, mainModule]),
  )}`;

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

async function resolvedMemoKey(source: string, mainModule: string | undefined): Promise<string> {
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

export async function moduleIdentityOf(
  files: WorkerModules,
  mainModule: string,
  where: string,
  cache?: ResolutionCache,
): Promise<string> {
  return moduleIdentityOfResolved(
    await resolveModules(files, resolveOptions(where, mainModule, cache)),
  );
}

export async function keepModulesOfIdentity(
  files: WorkerModules,
  mainModules: string[],
  whereOf: (mainModule: string) => string,
  cache?: ResolutionCache,
): Promise<void> {
  const kept = (async () => {
    for (const mainModule of mainModules) {
      const publisher = { iterateContextName: "/", where: whereOf(mainModule) };
      try {
        const { store, locks, wroteLock } = lockReadingStore();
        const resolved = await resolveModules(files, {
          ...resolveOptions(publisher.where, mainModule, cache),
          store,
        });
        const kvKey = await keptModulesKey(await moduleIdentityOfResolved(resolved), mainModule);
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

async function isKeptForLong(kvKey: string): Promise<boolean> {
  try {
    const { keys } = await env.MIND_KV.list({ prefix: kvKey, limit: 1 });
    const expiration = keys[0]?.name === kvKey ? keys[0].expiration : undefined;
    return !!expiration && expiration > Date.now() / 1000 + PRODUCED_MODULES_TTL_SECONDS / 2;
  } catch {
    return false;
  }
}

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
