import { RpcTarget as CapnwebRpcTarget } from "capnweb";
import { RpcTarget as WorkerRpcTarget } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { errorCode, thrownAsAnswer } from "iterate/lib";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import type { Caller } from "../caller.ts";
import { newChain } from "../cause.ts";
import { contextStub } from "../context-stub.ts";
import { defineItxHost, type ItxLoader } from "../host.ts";
import {
  IterateContextRpcTarget,
  sessionStatelessReach,
  statelessReach,
  type IterateContextNamespace,
} from "../iterate-context.ts";
import { mintOnBehalfOf, verifyOnBehalfOf, type OnBehalfOf } from "../on-behalf-of.ts";
import { SessionTeardown } from "../session.ts";
import { rpcSuccess } from "./dispatch.ts";
import { normalizeRewriteRuleConfigured, type ItxExpressionRewriteRule } from "./itx-expression-rewriting.ts";
import { DurableObjectNameCodec } from "./paths.ts";
import { executeScript, runLiveScript, runScriptModule, runSettlementOf } from "./run.ts";

let currentLoader: ItxLoader | undefined;
let currentSecret: (() => Promise<string>) | undefined;

defineItxHost({
  firstPartyFacets: {},
  get loader() { return currentLoader; },
  get signingSecret() { return currentSecret; },
});

afterEach(() => {
  currentLoader = undefined;
  currentSecret = undefined;
  vi.useRealTimers();
});

const MEMBER = { actor: "user_owner", email: "owner@example.com" };
const OTHER = { actor: "user_other", email: "other@example.com" };
const SECRET = "test-signing-secret";
const row = (match: string, target: string | null) => normalizeRewriteRuleConfigured({ match, target });

function makeHarness(options: {
  rules?: Record<string, ItxExpressionRewriteRule[]>;
  events?: Record<string, Array<{ offset: number; type: string; source: Record<string, unknown>; payload: unknown }>>;
  scriptItx?: Record<string, unknown>;
  signingSecret?: string;
} = {}) {
  const captured: Array<{
    iterateContextName: string;
    entrypointProps: Record<string, unknown>;
    cause: unknown;
    onBehalfOf?: OnBehalfOf;
    disposed: number;
  }> = [];
  let seq = 0;
  currentSecret = options.signingSecret ? async () => options.signingSecret! : undefined;
  currentLoader = {
    async prepareConfinedWorker(confined) {
      const code = (confined.source as Record<string, string>)["worker.js"]!;
      const mod = await import(/* @vite-ignore */ "data:text/javascript," + encodeURIComponent(code));
      return {
        loaderId: `test-loader-${++seq}`,
        retire: () => {},
        load: () => ({
          getEntrypoint: (_name: unknown, { props }: { props: Record<string, unknown> }) => ({
            async callWithCause(cause: unknown, steps: (string | [string, ...unknown[]])[], _from?: string, onBehalfOf?: OnBehalfOf) {
              const entry = { iterateContextName: confined.iterateContextName, entrypointProps: props, cause, onBehalfOf, disposed: 0 };
              captured.push(entry);
              const target = mod.default({
                getItx: () => ({ name: confined.iterateContextName, ...options.scriptItx, [Symbol.dispose]: () => { entry.disposed += 1; } }),
              });
              try {
                const [method, ...args] = Array.isArray(steps[0]) ? steps[0] : [steps[0]!];
                return await (target[method] as (...a: unknown[]) => unknown)(...args);
              } catch (error) {
                return thrownAsAnswer(error);
              }
            },
          }),
        }) as unknown as WorkerStub,
      };
    },
  };

  const namespace = {
    getByName: (name: string) => {
      const { path } = DurableObjectNameCodec.parse(name);
      const rules = options.rules?.[path] ?? [];
      return {
        rulesSnapshot: async () => ({ version: `v1:${path}:${Object.keys(options.rules ?? {}).length}`, ttlMs: 60_000, rules, routing: { fetchRoutes: {}, ingressTarget: null } }),
        read: async (afterOffset = 0, limit = 500) => ({
          events: (options.events?.[path] ?? []).filter((e) => e.offset > afterOffset).slice(0, limit),
          hasMore: false,
        }),
        append: async () => { throw new Error("live itx.run must not append events"); },
        recordLoopLimit: () => {},
        invokeSafe: async (expression: unknown[]) => {
          const step = expression[1] === "builtins" ? expression[2] : expression[1];
          if ((Array.isArray(step) ? step[0] : step) === "waitForEvent") throw new Error("live itx.run must not waitForEvent");
          if (rules.some((r) => r.match.length === 1 && r.target === null))
            return { ok: false as const, error: { code: "NO_ITX_EXPRESSION_MATCH", message: `${path} is masked` } };
          throw new Error(`unexpected DO invokeSafe at ${path}: ${JSON.stringify(expression)}`);
        },
      };
    },
  } as unknown as IterateContextNamespace;

  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
    exports: { ItxEntrypoint: ({ props }: { props: Record<string, unknown> }) => ({ __mintedProps: props }) },
  } as unknown as ExecutionContext;

  const run = (path: string, caller: Caller, args: unknown[], loaded = false) =>
    new IterateContextRpcTarget(
      namespace, DurableObjectNameCodec.address(path), new SessionTeardown(), () => {},
      caller, (loaded ? statelessReach : sessionStatelessReach)(namespace, ctx), loaded,
    ).invoke(["itx", ["run", ...args]]);

  return { run, captured };
}

test("identical functions get distinct origins without changing the worker source", async () => {
  const code = "async function (itx, origin) { return [itx.name, arguments.length, origin?.offset ?? null] }";
  const source = runScriptModule(code);
  const worker = (await import(/* @vite-ignore */ "data:text/javascript," + encodeURIComponent(source["worker.js"]))).default({
    getItx: () => ({ name: "local", [Symbol.dispose]() {} }),
  });
  const itx = { builtins: { workers: { get: async (opts: { source: unknown }) => (expect(opts.source).toEqual(source), worker) } } };
  expect(await Promise.all([
    executeScript(itx as never, code, { offset: 7, partIndex: 1 }),
    executeScript(itx as never, code, { offset: 8, partIndex: 0 }),
    executeScript(itx as never, code),
  ])).toEqual([["local", 2, 7], ["local", 2, 8], ["local", 1, null]]);
});

test("live itx.run returns plain values, bytes, streams, blobs, callbacks, and RpcTargets directly", async () => {
  const targetDisposed = vi.fn();
  class LiveWorkerTarget extends WorkerRpcTarget { ping(n: number) { return `worker:${n}`; } [Symbol.dispose]() { targetDisposed(); } }
  class LiveCapnwebTarget extends CapnwebRpcTarget { pong(s: string) { return `capnweb:${s}`; } }
  const harness = makeHarness({
    signingSecret: SECRET,
    scriptItx: { workerTarget: () => new LiveWorkerTarget(), capnwebTarget: () => new LiveCapnwebTarget() },
  });
  const run = (code: string) => harness.run("/live/types", { principal: MEMBER, grant: "grant_1" }, [code]);

  expect(await run("async () => ({ ok: true, n: 42 })")).toEqual({ ok: true, n: 42 });
  expect(await run("async () => undefined")).toBeUndefined();

  const bytes = await run("async () => new Uint8Array([0, 7, 42, 255])");
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect([...(bytes as Uint8Array)]).toEqual([0, 7, 42, 255]);

  const stream = (await run(
    `async () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("chunk-1:")); c.enqueue(new TextEncoder().encode("chunk-2")); c.close(); } })`,
  )) as ReadableStream<Uint8Array>;
  expect(stream).toBeInstanceOf(ReadableStream);
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(new TextDecoder().decode(chunk));
  expect(chunks).toEqual(["chunk-1:", "chunk-2"]);

  const blob = (await run('async () => new Blob(["hello"], { type: "text/plain" })')) as Blob;
  expect(blob).toBeInstanceOf(Blob);
  expect([blob.type, await blob.text()]).toEqual(["text/plain", "hello"]);
  expect(((await run("async () => (a, b) => a + b")) as (a: number, b: number) => number)(20, 22)).toBe(42);

  const wt = (await run("async (itx) => itx.workerTarget()")) as LiveWorkerTarget;
  expect(wt).toBeInstanceOf(WorkerRpcTarget);
  expect(wt.ping(7)).toBe("worker:7");
  expect(targetDisposed).not.toHaveBeenCalled();

  const ct = (await run("async (itx) => itx.capnwebTarget()")) as LiveCapnwebTarget;
  expect(ct).toBeInstanceOf(CapnwebRpcTarget);
  expect(ct.pong("ok")).toBe("capnweb:ok");
  expect(harness.captured.every((c) => c.disposed === 1)).toBe(true);
});

test("contextStub releases DO RPC sessions for bytes/blobs and keeps streams, targets, and callbacks live", async () => {
  class LiveTarget extends WorkerRpcTarget { value() { return 99; } }
  const invokeWith = async (value: unknown) => {
    const dispose = vi.fn();
    const ns = { getByName: () => ({ invokeSafe: async () => Object.assign(rpcSuccess(value), { [Symbol.dispose]: dispose }) }) } as unknown as IterateContextNamespace;
    return { got: await contextStub(ns, DurableObjectNameCodec.address("/stub-test"), "test").invoke(["itx", ["run", "async () => 1"]], [], { principal: null }), dispose };
  };

  const bytes = await invokeWith(new Uint8Array([1, 2, 3]));
  expect(bytes.got).toBeInstanceOf(Uint8Array);
  expect([...(bytes.got as Uint8Array)]).toEqual([1, 2, 3]);
  expect(bytes.dispose).toHaveBeenCalledOnce();

  const blob = await invokeWith(new Blob(["abc"], { type: "application/octet-stream" }));
  expect(blob.got).toBeInstanceOf(Blob);
  expect(await (blob.got as Blob).text()).toBe("abc");
  expect(blob.dispose).toHaveBeenCalledOnce();

  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9])); c.close(); } });
  for (const live of [stream, new LiveTarget(), (x: number) => x + 1]) {
    const res = await invokeWith(live);
    expect(res.got).toBe(live);
    expect(res.dispose).not.toHaveBeenCalled();
  }
});

test("live itx.run resolves through rewrite rules and refuses masked contexts without loading code", async () => {
  const AGENT = "/agents/jailed";
  const JAIL = "/jails/group/sandbox-1";
  const LOCKED = "/jails/locked";
  const harness = makeHarness({
    rules: {
      [AGENT]: [row("itx.run", `itx.cd(${JSON.stringify(JAIL)}).run`)],
      [JAIL]: [row("itx", null), row("itx.run", "itx.builtins.run")],
      [LOCKED]: [row("itx", null)],
    },
  });

  const bytes = await harness.run(AGENT, { principal: MEMBER }, ["async (itx) => new TextEncoder().encode(itx.name)"]);
  expect(new TextDecoder().decode(bytes as Uint8Array)).toBe(DurableObjectNameCodec.stringify(JAIL));
  expect(harness.captured.map((c) => c.iterateContextName)).toEqual([DurableObjectNameCodec.stringify(JAIL)]);

  await expect(harness.run(LOCKED, { principal: null, app: true }, ["async () => 1"], true))
    .rejects.toSatisfy((err: unknown) => errorCode(err) === "NO_ITX_EXPRESSION_MATCH");
  expect(harness.captured).toHaveLength(1);
});

test("live itx.run narrows authority, verifies turn/session, strips config privileges, and preserves nested onBehalfOf", async () => {
  const harness = makeHarness({
    signingSecret: SECRET,
    events: {
      "/chat": [
        { offset: 1, type: "msg", source: { origin: "/chat", principal: MEMBER }, payload: { memberTurn: true } },
        { offset: 2, type: "msg", source: { origin: "/chat", principal: OTHER }, payload: { memberTurn: true } },
      ],
    },
  });

  const memberCaller: Caller = { principal: MEMBER, grant: "grant_1", via: { appPage: "app.example.com" } };
  expect(await harness.run("/work/a", memberCaller, ["async () => 'ok'", { turn: "/chat@1", session: "/chat" }])).toBe("ok");

  const run = harness.captured[0]!;
  expect(run.entrypointProps.member).toBeUndefined();
  expect((run.entrypointProps.itx as { __mintedProps: unknown }).__mintedProps).toEqual({
    iterateContextName: DurableObjectNameCodec.stringify("/work/a"),
  });
  const cause = run.cause as { depth: number; onBehalfOf?: string };
  expect(cause.depth).toBe(1);
  expect(await verifyOnBehalfOf(cause.onBehalfOf, SECRET, Date.now())).toMatchObject({
    principal: MEMBER, grant: "grant_1", via: { appPage: "app.example.com" },
    turn: "/chat@1", session: "/chat", run: expect.stringMatching(/^\/work\/a#run:/),
  });
  expect(run.onBehalfOf?.member).toBeUndefined();

  await expect(harness.run("/work/a", memberCaller, ["async () => 1", { turn: "/chat@2" }])).rejects.toThrow(/another person wrote it/);
  await expect(harness.run("/work/a", { principal: null, app: true }, ["async () => 1", { turn: "/chat@1" }], true))
    .rejects.toThrow(/no person asked for this run/);
  expect(harness.captured).toHaveLength(1);

  expect(await harness.run("/work/b", { principal: null, app: true, config: true }, ["async () => 'confined'"], true)).toBe("confined");
  expect((harness.captured[1]!.entrypointProps.itx as { __mintedProps: unknown }).__mintedProps).toEqual({
    iterateContextName: DurableObjectNameCodec.stringify("/work/b"),
  });

  const token = await mintOnBehalfOf({ principal: MEMBER, grant: "grant_1", run: "/agents/main@9", turn: "/chat@1" }, SECRET, Date.now());
  await harness.run("/work/c", { principal: null, app: true, cause: { ...newChain("outer"), depth: 2, onBehalfOf: token } }, ["async () => 'nested'"], true);
  expect(harness.captured[2]!.cause).toMatchObject({ depth: 3, onBehalfOf: token });
});

test("live itx.run runs once, enforces loop limit, and validates inputs and loader", async () => {
  const harness = makeHarness();

  await expect(harness.run("/limits", { principal: MEMBER }, ["async () => { throw new TypeError('boom'); }"])).rejects.toThrow("boom");
  expect(harness.captured).toHaveLength(1);
  expect(harness.captured[0]!.disposed).toBe(1);

  await expect(harness.run("/limits", { principal: null, app: true, cause: { ...newChain("deep"), depth: 16 } }, ["async () => 1"], true))
    .rejects.toSatisfy((err: unknown) => errorCode(err) === "LOOP_LIMIT");
  await expect(harness.run("/limits", { principal: MEMBER }, ["   "])).rejects.toThrow(/script is the text/);
  for (const args of [["async () => 1", "bad"], ["async () => 1", { turn: "bad-turn" }], ["async () => 1", undefined, "extra"]])
    await expect(harness.run("/limits", { principal: MEMBER }, args)).rejects.toSatisfy((err: unknown) => errorCode(err) === "INVALID_INPUT");
  expect(harness.captured).toHaveLength(1);

  let attempts = 0;
  let retired = 0;
  currentLoader = {
    async prepareConfinedWorker() {
      attempts += 1;
      return {
        loaderId: "poison",
        retire: () => { retired += 1; },
        load: () => ({ getEntrypoint: () => ({ callWithCause: () => Promise.reject(new Error("Unable to deserialize cloned data")) }) }) as unknown as WorkerStub,
      };
    },
  };
  await expect(harness.run("/limits", { principal: MEMBER }, ["async () => 1"])).rejects.toSatisfy((err: unknown) => errorCode(err) === "UNAVAILABLE");
  expect([attempts, retired]).toEqual([1, 1]);

  currentLoader = undefined;
  await expect(harness.run("/limits", { principal: MEMBER }, ["async () => 1"])).rejects.toSatisfy((err: unknown) => errorCode(err) === "UNAVAILABLE");
});

test("deadlines enforce RUN_DEADLINE_MS and dispose late results for live and durable runs", async () => {
  vi.useFakeTimers();
  currentLoader = { async prepareConfinedWorker() { throw new Error("unused"); } };
  const liveDispose = vi.fn();
  const durableDispose = vi.fn();
  const liveDeferred = Promise.withResolvers<unknown>();
  const durableDeferred = Promise.withResolvers<unknown>();

  const liveError = runLiveScript({
    path: "/slow",
    caller: { principal: MEMBER },
    script: "async () => await new Promise(() => {})",
    readContext: () => ({ read: async () => ({ events: [], scannedThroughOffset: 0, atHead: true }) }),
    workers: () => ({ get: () => ({ run: () => liveDeferred.promise }) }),
  }).catch((e: unknown) => e);
  const durableSettlement = runSettlementOf(durableDeferred.promise);

  await vi.advanceTimersByTimeAsync(RUN_DEADLINE_MS);
  expect(await liveError).toMatchObject({ failureKind: "deadline", message: expect.stringMatching(/did not finish within 10 minutes/) });
  expect(await durableSettlement).toMatchObject({ status: "failed", failureKind: "deadline", error: expect.stringMatching(/did not finish within 10 minutes/) });

  liveDeferred.resolve({ [Symbol.dispose]: liveDispose });
  durableDeferred.resolve({ [Symbol.dispose]: durableDispose });
  await Promise.resolve();
  await Promise.resolve();
  expect(liveDispose).toHaveBeenCalledOnce();
  expect(durableDispose).toHaveBeenCalledOnce();
});

test("durable runSettlementOf persists JSON values and refuses live RPC values while cleaning them up", async () => {
  const plainDispose = vi.fn();
  const plainObj = Object.assign({ ok: true, when: new Date("2026-01-01T00:00:00.000Z") }, { [Symbol.dispose]: plainDispose });
  expect(await runSettlementOf(Promise.resolve(plainObj))).toEqual({ status: "succeeded", result: { ok: true, when: "2026-01-01T00:00:00.000Z" } });
  expect(plainDispose).toHaveBeenCalledOnce();
  expect(await runSettlementOf(Promise.resolve(undefined))).toEqual({ status: "succeeded", result: undefined });

  const cancelled = vi.fn();
  const targetDispose = vi.fn();
  class MyTarget extends WorkerRpcTarget { [Symbol.dispose]() { targetDispose(); } }

  for (const [value, pattern] of [
    [new Uint8Array([1, 2, 3]), /JSON-persistable.*Uint8Array/],
    [{ ok: true, payload: new Uint8Array([4]) }, /Uint8Array/],
    [new ReadableStream({ cancel() { cancelled(); } }), /ReadableStream/],
    [new Blob(["hi"]), /Blob/],
    [() => 1, /function or RPC stub/],
    [new MyTarget(), /RpcTarget/],
  ] as const) {
    expect(await runSettlementOf(Promise.resolve(value))).toMatchObject({ status: "failed", failureKind: "runtime", error: expect.stringMatching(pattern) });
  }
  expect(cancelled).toHaveBeenCalledOnce();
  expect(targetDispose).toHaveBeenCalledOnce();
});
