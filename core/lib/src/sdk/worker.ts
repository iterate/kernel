import type {
  GoldenTicket,
  InstalledAppRoots,
  IterateContextApi,
  IterateContextApiWith,
  ReadEventsOptions,
} from "../api.ts";
import type { StreamEvent, StreamEventInput } from "../stream/processor.ts";
import type { Person, Principal } from "../principal.ts";
import type { auth } from "./auth.ts";
import { currentCallerPath, currentOnBehalfOf, type OnBehalfOf } from "./caller.ts";
export { itxScope } from "./itx-scope.ts";
export type McpClient = {
  name?: string;
  version?: string;
  person?: Person;
  member?: Principal;
};
export {
  proofsFromCaller,
  redactCredential,
  type Attenuator,
  type CallerView,
  type Credential,
  type Proof,
  type RawCredential,
} from "../proof.ts";
export type { GoldenTicket, OnBehalfOf };

export function callerPath(): string {
  const path = currentCallerPath();
  if (!path)
    throw new Error("callerPath() is known only inside a method the platform called, not fetch");
  return path;
}

export function onBehalfOf(): OnBehalfOf | undefined {
  return currentOnBehalfOf();
}

export type Capabilities<Scope = IterateContextApi> = {
  getItx(): Scope & Disposable;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

export type MemberRunOptions = {
  script: string;
  path?: string;
  pathPrefix?: string;
  turn?: string;
  session?: string;
  inheritRoot?: boolean;
};

export type StatelessCapabilities<Scope = IterateContextApi> = Capabilities<Scope> & {
  getMemberItx(): (Scope & Disposable) | null;
  memberRun?(options: MemberRunOptions): Promise<unknown>;
  props?: unknown;
  commits: Readonly<Record<string, string>>;
  waitUntil(promise: Promise<unknown>): void;
  onBehalfOf(): OnBehalfOf | undefined;
};

export type StatefulCapabilities<Scope = IterateContextApi> = Capabilities<Scope> & {
  iterateContextName: string;
  name: string;
  path: string;
  storage: DurableObjectStorage;
  sql: SqlStorage;
  kv: SyncKvStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
  setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void;
  fedByPushes?: true;
  codeId?: string;
  getRootItx?(): IterateContextApi & Disposable;
};

export type FacetProps = {
  iterateContextName: string;
  name: string;
  path?: string;
  shared?: true;
  fedByPushes?: true;
  codeId?: string;
};

export type ItxEntrypointService = {
  get(): IterateContextApi;
  fetch(request: Request): Promise<Response>;
};
export type ProcessorScope = {
  append(...events: StreamEventInput[]): Promise<unknown>;
  readEvents(afterOffset?: number, limit?: number, options?: ReadEventsOptions): Promise<unknown>;
  processors: { claim(name: string, at: number | null): Promise<unknown> };
  cd(path: string): { append(...events: StreamEventInput[]): Promise<unknown> };
};

export type IterateConfigProcessEventArgs<App extends keyof InstalledAppRoots = never> = {
  event: StreamEvent;
  itx: IterateContextApiWith<App>;
};

export type Integration = {
  fetch?(
    request: Request,
    host: Pick<StatelessCapabilities, "getItx"> & { auth: typeof auth },
  ): Promise<Response>;
  processEvent?(args: IterateConfigProcessEventArgs): Promise<void>;
};
