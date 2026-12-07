import { env } from "cloudflare:workers";
import type { ActRule, GateAnswer } from "iterate/acts";
import type { Principal } from "iterate/principal";
import type { StreamEventInput } from "iterate/stream/processor";
import { codedError } from "iterate/lib";
import { reachableContext } from "./context-stub.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import type { MemberOfRequest, PersonOfRequest } from "./caller.ts";
import type { BuildBuiltInsDeps, BuiltInScope } from "./context/built-ins.ts";
import type { PrepareConfinedWorkerOptions } from "./context/worker-loader.ts";
import type { IterateContextDurableObject } from "./iterate-context-durable-object.ts";
import type { ReachableContext } from "./stream/stream.ts";

export interface ItxHost {
  mindSlug?: string;
  mindId?: string;
  birthEvents?(path: string): readonly StreamEventInput[];
  wakeEvents?(path: string): readonly StreamEventInput[];
  signingSecret?(): Promise<string>;
  firstPartyFacets: Record<string, FirstPartyFacet>;
  roots?: Record<string, ItxHostRoot>;
  loader?: ItxLoader;
  metrics?: Pick<AnalyticsEngineDataset, "writeDataPoint">;
  loadedCodeRequestHeaders?(): Record<string, string>;
  egress?(request: Request, from: { path: string; signFor?: string }): Promise<Response>;
  acts?: {
    verbRules(): Promise<readonly ActRule[]>;
    ask(input: { text: string; from?: string; wait?: boolean }): Promise<GateAnswer>;
  };
}

export type FirstPartyFacet = {
  className: string;
  placement?: { where: string; mayBeHostedOn(path: string): boolean };
  consumes?: readonly string[];
};

export type ItxHostRoot = {
  description: string;
  build(scope: ItxHostRootContext): unknown;
  everyContext?: boolean;
  ofItsContext?: boolean;
  secretArgs?: Record<string, readonly SecretArgPlace[]>;
};

export type SecretArgPlace = readonly [number, ...string[]];

export type ItxHostRootContext = Pick<
  BuildBuiltInsDeps,
  "path" | "caller" | "context" | "egress" | "invokeAs" | "itx" | "connections"
>;

export type LibraryItx = Pick<BuiltInScope, "fetch" | "builtins" | "cd">;

export interface ItxLoader {
  prepareConfinedWorker(options: PrepareConfinedWorkerOptions): Promise<{
    loaderId: string;
    load(): WorkerStub;
    keep?(): Promise<{ modules: string; ms: number; shared?: true }>;
    retire(): void;
  }>;
}

let definedHost: ItxHost | undefined;

export function defineItxHost(host: ItxHost): void {
  if (definedHost) throw new Error("defineItxHost: this Worker already defined its host");
  definedHost = host;
}

export function itxHost(): ItxHost {
  if (!definedHost)
    throw new Error(
      "core-itx: no host defined — call defineItxHost({ firstPartyFacets }) at the Worker's module scope",
    );
  return definedHost;
}

type ItxEnv = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  CF_VERSION_METADATA: WorkerVersionMetadata;
};

export const contexts = () => (env as unknown as ItxEnv).CONTEXTS;
export const deployId = () => (env as unknown as ItxEnv).CF_VERSION_METADATA.id;

export function itxLoader(needs: string): ItxLoader {
  const { loader } = itxHost();
  if (!loader)
    throw codedError("UNAVAILABLE", `${needs}: this Worker loads no code (its host has no loader)`);
  return loader;
}

const itxEntrypointsByCtx = new WeakMap<object, Map<string, Fetcher>>();

export function itxEntrypointFor(
  ctx: DurableObjectState | ExecutionContext,
  iterateContextName: string,
  config?: boolean,
  visitor?: { member: MemberOfRequest } | { person: PersonOfRequest },
  processor?: { name: string; path: string },
  loadedByConfig?: boolean,
): Fetcher {
  const mint = (
    ctx.exports as { ItxEntrypoint?: (options: { props: object }) => Fetcher } | undefined
  )?.ItxEntrypoint;
  if (!mint)
    throw codedError(
      "UNAVAILABLE",
      "loaded code: this Worker mints no env.ITX for it (it exports no ItxEntrypoint)",
    );
  if (visitor)
    return mint({
      props: { iterateContextName: DurableObjectNameCodec.stringify("/"), ...visitor },
    });
  const minted = itxEntrypointsByCtx.get(ctx) ?? new Map<string, Fetcher>();
  itxEntrypointsByCtx.set(ctx, minted);
  const key = [
    config ? "config" : loadedByConfig ? "loadedByConfig" : "",
    iterateContextName,
    processor?.name ?? "",
  ].join("\0");
  const known = minted.get(key);
  if (known) return known;
  const stub = mint({
    props: {
      iterateContextName,
      ...(config && { config: true }),
      ...(!config && loadedByConfig && { loadedByConfig: true }),
      ...(processor && { processor }),
    },
  });
  minted.set(key, stub);
  return stub;
}

export function shareSessionEntrypoint(
  ctx: DurableObjectState | ExecutionContext,
  iterateContextName: string,
  onBehalfOf: { principal: Principal; share: string },
): Fetcher {
  const mint = (ctx.exports as { ItxEntrypoint?: (options: { props: object }) => Fetcher } | undefined)
    ?.ItxEntrypoint;
  if (!mint)
    throw codedError("UNAVAILABLE", "a share: this Worker mints no itx (it exports no ItxEntrypoint)");
  return mint({ props: { iterateContextName, onBehalfOf } });
}

export function contextAt(path: string): ReachableContext {
  const address = DurableObjectNameCodec.address(path);
  return reachableContext(contexts(), address, "host", { readsRunSettlements: true });
}
