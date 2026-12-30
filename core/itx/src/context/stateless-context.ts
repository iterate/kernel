import { InvokeHandle, type ItxExpression } from "iterate/expression";
import { crossingOneMore, type Cause } from "../cause.ts";
import type { Caller } from "../caller.ts";
import type { IterateContextNamespace } from "../iterate-context.ts";
import { metrics } from "../metrics.ts";
import { reachableContext } from "../context-stub.ts";
import { itxEntrypointFor, itxHost, type LibraryItx } from "../host.ts";
import {
  buildIdentityRoots,
  buildPortableBuiltIns,
  callContext,
  workersRoot,
} from "./built-ins.ts";
import { egress } from "./egress.ts";
import { ItxExpressionResolver, refuseMoreArguments } from "./itx-expression-rewriting.ts";
import { DurableObjectNameCodec, type DurableObjectAddress } from "./paths.ts";
import { runLiveScript } from "./run.ts";
import { ruleSnapshots, StaleTable, type RulesSnapshotAnswer } from "./rule-snapshots.ts";
import { ROOT_TABLE_FORMAT } from "./root-table.ts";
import type { ReachableContext } from "../stream/stream.ts";

// Columns 12 and 13 identify the initiating reader and its context age.
const reader = { object: 1, http: 2, upgrade: 3, session: 4, rpc: 5 } as const;
const firstReach = new WeakMap<object, number>();

export function contextReach(args: {
  namespace: IterateContextNamespace;
  ctx: DurableObjectState | ExecutionContext;
  rootReader?: "http" | "upgrade" | "session";
  ambient?: () => Pick<Caller, "delivery" | "cause">;
  readContext?: (path: string) => Pick<ReachableContext, "read">;
}) {
  const { namespace } = args;
  if (!firstReach.has(args.ctx)) firstReach.set(args.ctx, Date.now());
  const ambient: () => Pick<Caller, "delivery" | "cause"> = args.ambient || (() => ({}));
  const nameOf = (path: string) => DurableObjectNameCodec.stringify(path);
  const stubOf = (path: string) => namespace.getByName(nameOf(path));
  const addressOf = (path: string) => DurableObjectNameCodec.address(path);
  const contextOf = (path: string) =>
    reachableContext(namespace, addressOf(path), "itx");
  const resolverAt = (path: string, cause: Cause | undefined, app?: true) =>
    statelessResolverFor({
      namespace,
      address: addressOf(path),
      caller: { principal: null, app, cause },
      ctx: args.ctx,
    });
  const loadedCodeAt = (path: string, cause: Cause | undefined) => (call: ItxExpression) =>
    resolverAt(path, cause, true).invoke(call);
  // workerd wraps the answer in an RPC type. Each attempt gets a fresh stub.
  const readRoot = (ifVersion?: string, plain?: true, probeAt?: number) => {
    const root = stubOf("/");
    return (plain
      ? root.rulesSnapshot(ifVersion, undefined, probeAt)
      : root.rulesSnapshot(ifVersion, ROOT_TABLE_FORMAT)) as unknown as Promise<RulesSnapshotAnswer>;
  };
  const { ctx } = args;
  if ("storage" in ctx) readRoot.syncWrites = () => ctx.storage.sync();
  readRoot.relay = (version: string | undefined, probeAt: number) => {
    // Only the mind host exports this loopback. A library host without it
    // keeps the direct path. A rejected relay never triggers a second send here.
    const relay = (ctx.exports as {
      RootSnapshotRelay?: (options: { props: { rootRead: true } }) => {
        read(version: string | undefined, probeAt: number): Promise<RulesSnapshotAnswer>;
      };
    } | undefined)?.RootSnapshotRelay;
    return relay?.({ props: { rootRead: true } }).read(version, probeAt);
  };
  const read = (path: string) =>
    path === "/"
      ? readRoot
      : (ifVersion?: string) =>
          stubOf(path).rulesSnapshot(ifVersion) as unknown as Promise<RulesSnapshotAnswer>;
  const keepAlive = (reading: Promise<unknown>) => args.ctx.waitUntil(reading);
  const measureSnapshot = (
    name: string,
    values: number[],
    outcome: string,
    writeMs: number,
    totalSends: number,
    readers: number,
    context: string,
  ) => {
    const source = args.rootReader ?? ("blockConcurrencyWhile" in args.ctx ? "object" : "rpc");
    const age = Date.now() - firstReach.get(args.ctx)!;
    values.splice(11, 0, reader[source], age);
    // Column 18. -1 absent, -2 still pending at finish, -3 failed.
    // 19–20 are cumulative over the same lookup including an earlier
    // prediction. Use the terminal point instead of summing these values.
    values.push(writeMs, totalSends, readers);
    metrics(itxHost().metrics, context)(name, values, outcome);
  };
  const snapshotOf = (path: string) =>
    ruleSnapshots.get(nameOf(path), args.ctx, read(path), keepAlive, measureSnapshot);
  const workersOf = (
    path: string,
    caller: Caller,
    hops: number,
    vouched: boolean,
    byConfigRow?: boolean,
  ) => {
    const cause = () => {
      const now = caller.cause ?? ambient().cause;
      return now && hops ? crossingOneMore(now, path, hops) : now;
    };
    return workersRoot({
      path,
      iterateContextName: nameOf(path),
      itxEntrypoint: (config, visitor, loadedByConfig) =>
        itxEntrypointFor(args.ctx, nameOf(path), config, visitor, undefined, loadedByConfig),
      invoke: (call) => loadedCodeAt(path, cause())(call),
      namedWorker: async (source) => {
        const { at, spec, vouched } = await resolverAt(path, cause()).namedWorker(source);
        return { spec, vouched, invoke: (call) => loadedCodeAt(at, cause())(call) };
      },
      keyScopeOf: async (source) =>
        (await resolverAt(path, cause()).publishedConfigCall(source)).scope,
      caller: () => caller,
      delivery: () => ambient().delivery,
      cause,
      vouched,
      byConfigRow,
    });
  };
  const runOf = (targetPath: string, caller: Caller) => (
    script: unknown,
    options?: unknown,
    ...more: unknown[]
  ) => {
    refuseMoreArguments("itx.run(script, options?)", more);
    return runLiveScript({
      path: targetPath,
      caller,
      script,
      options,
      readContext: args.readContext ?? contextOf,
      workers: (scriptCaller) => workersOf(targetPath, scriptCaller, 0, false),
    });
  };
  return {
    contextOf,
    loadedCodeAt,
    recordLoopLimit: (path: string, cause: Cause, message: string) =>
      args.ctx.waitUntil(stubOf(path).recordLoopLimit(cause, message)),
    snapshotOf,
    renewRootForWorker: (known: { at: string; vouched: boolean; validUntil: number }) =>
      ruleSnapshots.renewRootForWorker(known, args.ctx, readRoot, keepAlive, measureSnapshot),
    heldSnapshotOf: (path: string) => ruleSnapshots.held(nameOf(path)),
    predictWakeRoot: () => ruleSnapshots.prefetchRoot(args.ctx, readRoot, keepAlive, measureSnapshot, "wake"),
    snapshotAhead: (path: string) => {
      if (path === "/") ruleSnapshots.prefetchRoot(args.ctx, readRoot, keepAlive, measureSnapshot);
      else keepAlive(snapshotOf(path).catch(() => undefined));
    },
    located: (path: string, expression: ItxExpression, callArgs: unknown[], caller: Caller) => {
      const sentAt = Date.now();
      return callContext(
        () => contextOf(path),
        expression,
        callArgs,
        caller,
        path,
        () => ambient().delivery,
      ).catch((error: unknown) => {
        if (error instanceof StaleTable && error.table)
          ruleSnapshots.put(nameOf(path), error.table, sentAt);
        throw error;
      });
    },
    workersOf,
    runOf,
  };
}

export function statelessResolverFor(args: {
  namespace: IterateContextNamespace;
  address: DurableObjectAddress;
  caller: Caller;
  ctx: DurableObjectState | ExecutionContext;
}): ItxExpressionResolver {
  const { address, caller } = args;
  const { path } = address;
  const reach = contextReach({
    namespace: args.namespace,
    ambient: () => ({ cause: caller.cause }),
    ctx: args.ctx,
  });
  const context = reach.contextOf;
  const resolverUnder = (callerNow: Caller): ItxExpressionResolver => {
    const build = (): Record<string, unknown> => ({
      ...buildPortableBuiltIns({
        path,
        context,
        egress: (request, options) => egress(request, { cause: callerNow.cause, path, ...options }),
        afterTheAnswer: (work) => args.ctx.waitUntil(work),
        caller: () => callerNow,
        invokeAs: (callerThere, call) => resolverUnder(callerThere).invoke(call),
        itx: libraryItx,
        run: (script, options) => reach.runOf(path, callerNow)(script, options),
      }),
      ...buildIdentityRoots({ path, caller: () => callerNow }),
    });
    const resolver = new ItxExpressionResolver({
      reach,
      builtIns: build,
      path,
      caller: () => callerNow,
    });
    return resolver;
  };
  const { app: _loadedCode, ...libraryCaller } = caller;
  const libraryItx = new InvokeHandle((steps) =>
    resolverUnder({ ...libraryCaller, libraryHop: true }).invoke(["itx", ...steps]),
  ) as unknown as LibraryItx;
  return resolverUnder(caller);
}
