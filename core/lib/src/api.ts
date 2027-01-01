import type {
  Ai,
  AiGatewayLog,
  AiGatewayPatchLog,
  AIGatewayUniversalRequest,
  AiWebSearchRequest,
  ConversionRequestOptions,
  ConversionResponse,
  ImageDrawOptions,
  ImageInfoResponse,
  ImageInputOptions,
  ImageOutputOptions,
  ImageTransform,
  ImageTransformationOutputOptions,
  ImageTransformationResponseOptions,
  R2HTTPMetadata,
  R2Range,
  SupportedFileFormat,
  TextOptions,
  UniversalGatewayOptions,
} from "@cloudflare/workers-types";
import type {
  InvokeHandle,
  ItxExpression,
  ItxExpressionInput,
} from "./expression.ts";
import type { ActRule, WaitingApprovals } from "./acts.ts";
import type { Principal } from "./principal.ts";
import type { Envelope } from "./signed.ts";
import type { StreamEvent, StreamEventInput } from "./stream/processor.ts";
import type { RunRequested } from "./stream/run.ts";

/** Why a live lend ended. Only a lost pager or a disconnected transport can recover. */
export type LendEnd = "lost" | "revoked" | "replaced" | "closed" | "recalled" | "disconnected";

/** Display hints only. The catalogue stores these fields alongside address, kind and online. */
export type GadgetPresentation = {
  title?: string;
  icon?: string;
  /** View name on this gadget's own context. */
  detail?: string;
  /** Absolute context path for call history. */
  room?: string;
};

export interface StreamPage {
  events: StreamEvent[];
  scannedThroughOffset: number;
  atHead: boolean;
  atStart?: boolean;
  stoppedBy?: "rows" | "size";
  version?: number;
  versionStartedAtOffset?: number;
}

export type ReadEventsOptions = {
  includeEphemeral?: boolean;
  allVersions?: boolean;
  types?: readonly string[];
  before?: number | true;
};

export type WaitForEventFilter = {
  type?: string | string[];
  payload?: Record<string, string | number | boolean | null>;
  afterOffset?: number;
  timeoutMs?: number;
};

export interface ActorDescription {
  description: string;
  typescript: string;
}

/** Script surface of a context, including zero-argument discovery on its named roots. */
export type Described<T = IterateContextApi> = { describe(): Promise<ActorDescription> } & {
  [K in keyof T]: T[K] & { describe(): Promise<ActorDescription> };
};

export type RewriteRuleConfigured = {
  match: ItxExpressionInput;
  target: ItxExpressionInput | null;
  description?: string;
  typescript?: string;
  lentBy?: string;
};

export type RewriteRuleListEntry = {
  match: string;
  target: string | null;
  description?: string;
  typescript?: string;
  lentBy?: string;
  byConfig?: true;
  context: string;
};

export type SubscriptionListEntry = {
  name: string;
  target: string;
  consumes?: string[];
  configuredAtOffset: number;
  afterOffset?: number;
  ordered?: false;
  pending?: number;
  paused?: boolean;
  filter?: string;
  copy?: EventCopyTarget;
  hostedFacet?: {
    name: string;
    className: string;
    cacheKey?: string;
    mainModule?: string;
    source?: unknown;
    restarts: number;
  };
  cursor?: {
    confirmedOffset: number;
    attempt: number;
    nextAttemptAtMs?: number;
  };
  halted?: { afterOffset: number; attempts: number; error?: string };
  heldBy?: { principal: Principal; via?: { appPage: string } };
  personAppends?: PersonAppendRule[];
};

export type GoldenTicket = {
  id: string;
  path: string;
  createdBy?: string;
  label?: string;
};

export type GoldenTicketCreateOptions = {
  label?: string;
  maxUses?: number;
  expiresInSeconds?: number;
};

export type GoldenTicketCreated = {
  id: string;
  token: string;
  path: string;
  createdBy?: string;
  expiresAt: number;
};

export type GoldenTicketSummary = {
  id: string;
  path: string;
  createdBy?: string;
  label?: string;
  maxUses?: number;
  uses: number;
  expiresAt: number;
};

// Object rules match only exact deep-equal payloads (jsonEqual).
export type PersonAppendRule = string | { type: string; payload: Record<string, unknown> };

export type EventCopyTarget = { path: string; type?: string; payload?: string };

export type WorkerSource = Record<string, string> | ItxExpressionInput;

export type FacetSpec = {
  source: WorkerSource;
  cacheKey?: string;
  className: string;
  mainModule?: string;
  shared?: boolean;
};

export type RepoFacetRef = {
  repo: string;
  facet: string;
  commitOid?: string;
};

export type ScheduleReceipt = { key: string; scheduledAtOffset: number };

export type ScheduleKey = string | [string, string];

export type ScheduleWhen =
  | { at: string }
  | { afterMs: number }
  | { afterMs: number; continues: true }
  | { everyMs: number };

export type ScheduledAppendInput = {
  key: ScheduleKey;
  when: ScheduleWhen;
  events: Pick<StreamEventInput, "type" | "payload" | "metadata">[];
};

export type ScheduledAppend = {
  key: string;
  when: ScheduleWhen;
  events: Pick<StreamEventInput, "type" | "payload" | "metadata">[];
  nextAt: string;
  scheduledAtOffset: number;
  source?: StreamEventInput["source"];
  failure?: { error: string; offset: number };
};

export type SecretMaterial = string | Record<string, unknown>;

export type SecretProxy = { mind: string; url: string };

export type ClientAuth = "client_secret_basic" | "client_secret_post" | "none";

export type CloudClientName = { cloud: string; origin: string };

export type SecretRefresh =
  | {
      kind: "oauth-refresh-token";
      tokenEndpoint: string;
      clientAuth?: ClientAuth;
      resource?: string;
      client?: { platform: IntegrationProvider } | CloudClientName;
      statuses?: number[];
    }
  | {
      kind: "github-app-installation";
      apiOrigin: string;
      installationId: string;
      client: { platform: "github" } | { mind: "github" } | CloudClientName;
      statuses?: number[];
    }
  | { kind: "worker"; source: string; statuses?: number[] };

export type SecretCatalogEntry = {
  path: string;
  urls: string[];
  refresh?: SecretRefresh["kind"];
  cloud?: string;
  cloudOrigin?: string;
  refreshSourceSha256?: string;
  createdAt: string;
  public?: Record<string, string>;
  proxy?: SecretProxy;
  borrowed?: {
    lendId: string;
    lender: { userId: string; email?: string } | { instance: true };
    integration?: { provider: string; account: string; externalId: string };
  };
};

export const SECRET_OPERATIONS = [
  "signHmac",
  "verifyHmac",
  "verifyEquals",
  "signStatement",
  "seal",
  "unseal",
] as const;
export type SecretOperation = (typeof SECRET_OPERATIONS)[number];

export type SecretBodyField = { method: string; url: string; field: string; form?: true };

export type SecretUses = {
  placement?: "header" | "url";
  bodyFields?: SecretBodyField[];
  operations?: SecretOperation[];
  lendTo?: string[] | null;
  statementPaths?: string[];
};

export type SecretStatementSigning = {
  mind: string;
  path: string;
  type: string;
  payload?: Record<string, unknown>;
  about?: string[];
  expiresInSeconds?: number;
};

export type CollectSecretInput = {
  path: string;
  egress: { urls: string[] };
  description?: string;
  fields?: CollectSecretField[];
  redirectUrl?: string;
  anyoneWithLink?: boolean;
} & SecretUses;

export type CollectSecretField = {
  name: string;
  label: string;
  multiline?: boolean;
  public?: boolean;
  placeholder?: string;
  pattern?: string;
};

export type CollectSecretLink = { path: string; url: string };

export type SecretHmacVerification = {
  payload: string | Uint8Array;
  signature: string;
  field?: string;
  derive?: SecretKeyDerivation;
  algorithm?: "SHA-256" | "SHA-1";
  encoding?: "hex" | "base64";
};

export type SecretKeyDerivation = { info: string };

export type SecretSealing = { info: string; plaintext: string; field?: string };

export type SecretUnsealing = { info: string; sealed: string; field?: string };

export type SecretHmacSigning = {
  payload: string | Uint8Array;
  field?: string;
  encoding?: "hex" | "base64";
  derive?: SecretKeyDerivation;
};

export type SecretEqualsVerification = {
  value: string;
  field?: string;
};

export type IntegrationProvider = "slack" | "google" | "cloudflare" | "github" | "x";

export type SecretOAuthClient = CloudClientName & {
  accounts?: string[];
};

export type SecretOAuthOptions = {
  /** A public client grant with no automatic refresh. Requires revocationEndpoint. Delete reports whether revocation succeeded. */
  temporary?: boolean;
  /** For a temporary grant, paste the provider's loopback redirect into the vault page. */
  loopbackRedirectUri?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  client?: SecretOAuthClient;
  install?: boolean;
  next?: string;
  completedByUserId?: string;
  clientAuth?: ClientAuth;
  scope?: string;
  grantedWithin?: string[];
  revocationEndpoint?: string;
  urls?: string[];
  extra?: Record<string, string>;
  expectAccount?: string;
  account?: {
    url: string;
    id: string;
    name?: string;
    method?: "GET" | "POST";
    body?: unknown;
  };
  anyoneWithLink?: boolean;
  straightToProvider?: boolean;
  /** Control-plane hostname of the OAuth peer. */
  meld?: string;
  programmatic?: boolean;
} & SecretUses;

export type R2ObjectRecord = {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  checksums: Record<string, string>;
  uploaded: string;
  httpMetadata: R2HTTPMetadata;
  customMetadata: Record<string, string>;
  range?: R2Range;
  storageClass: string;
};

export type CfBrowserQuickAction =
  | "content"
  | "screenshot"
  | "pdf"
  | "markdown"
  | "snapshot"
  | "scrape"
  | "json"
  | "links"
  | "crawl";

export type CfBrowserQuickActionOptions = Record<string, unknown> &
  ({ url: string } | { html: string });

export type CfBrowserSessionOptions = {
  keepAlive?: number;
  recording?: boolean;
  location?: string;
  guardrails?: { allowedDomains?: string[]; allowedDomainSets?: string[] };
};

export type CfBrowserTarget = {
  id: string;
  type: string;
  url: string;
  title?: string;
  description?: string;
  webSocketDebuggerUrl?: string;
  devtoolsFrontendUrl?: string;
};

export type CfBrowserPage = {
  sessionId: string;
  targetId: string;
  url: string;
  title: string;
  loaded: boolean;
};

export type CfBrowserCdpOptions = { targetId?: string; timeoutMs?: number };

export type ItxAiApi = Pick<Ai, "run" | "models"> & {
  toMarkdown(): ItxToMarkdownService;
  toMarkdown(
    files: ItxMarkdownDocument[],
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse[]>;
  toMarkdown(
    files: ItxMarkdownDocument,
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse>;
  gateway(gatewayId: string): ItxAiGateway;
  websearch(request: AiWebSearchRequest): Promise<ItxWebSearchAnswer>;
};

export type ItxMarkdownDocument =
  | { name: string; blob: Uint8Array | ArrayBuffer | string; type?: string }
  | { name: string; data: string; type?: string };

export type ItxToMarkdownService = {
  transform(
    files: ItxMarkdownDocument[],
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse[]>;
  transform(
    files: ItxMarkdownDocument,
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse>;
  supported(): Promise<SupportedFileFormat[]>;
};

export type ItxAiGateway = {
  getLog(logId: string): Promise<AiGatewayLog>;
  patchLog(logId: string, data: AiGatewayPatchLog): Promise<void>;
  getUrl(provider?: string): Promise<string>;
  run(
    data: AIGatewayUniversalRequest | AIGatewayUniversalRequest[],
    options?: { gateway?: UniversalGatewayOptions; extraHeaders?: object },
  ): Promise<unknown>;
};

export type ItxWebSearchAnswer = {
  items: ({ url: string; title: string; description?: string } & Record<
    string,
    unknown
  >)[];
  metadata: { query: string; requestId: string; latencyMs: number } & Record<
    string,
    unknown
  >;
};

export type CfBrowserApi = {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  quickAction(
    action: CfBrowserQuickAction,
    options: CfBrowserQuickActionOptions,
  ): Promise<unknown>;
  openPage(
    input: { url: string } & CfBrowserSessionOptions,
  ): Promise<CfBrowserPage>;
  navigate(
    sessionId: string,
    url: string,
    options?: CfBrowserCdpOptions,
  ): Promise<CfBrowserPage>;
  cdp(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
    options?: CfBrowserCdpOptions,
  ): Promise<unknown>;
  acquire(
    options?: CfBrowserSessionOptions & {
      targets?: boolean;
      liveViewUrlExpiresInMs?: number;
    },
  ): Promise<{ sessionId: string; targets?: CfBrowserTarget[] }>;
  getSession(sessionId: string): Promise<Record<string, unknown> | null>;
  closeSession(sessionId: string): Promise<{ status: "closing" | "closed" }>;
  getLiveView(
    sessionId: string,
    options?: {
      mode?: "devtools" | "tab" | "full";
      targetId?: string;
      expiresInMs?: number;
      guardrails?: { mode: "readonly" };
    },
  ): Promise<{
    webSocketDebuggerUrl: string;
    devtoolsFrontendUrl: string;
    id: string;
  }>;
  limits(): Promise<{
    activeSessions: number;
    maxConcurrentSessions: number;
    allowedBrowserAcquisitions: number;
    timeUntilNextAllowedBrowserAcquisition: number;
    usedBrowserTimeSeconds?: number;
  }>;
  devtools: {
    getVersion(sessionId: string): Promise<Record<string, unknown>>;
    listTargets(sessionId: string): Promise<CfBrowserTarget[]>;
    getTarget(sessionId: string, targetId: string): Promise<CfBrowserTarget>;
    newTarget(sessionId: string, url?: string): Promise<CfBrowserTarget>;
    activateTarget(
      sessionId: string,
      targetId: string,
    ): Promise<{ message: string }>;
    closeTarget(
      sessionId: string,
      targetId: string,
    ): Promise<{ message: string }>;
  };
};

export type CfImageSource =
  | Uint8Array
  | ArrayBuffer
  | ReadableStream<Uint8Array>
  | string
  | URL
  | Pick<FileHandle, "bytes">;

export type CfImagesFile = Pick<FileHandle, "put"> | string;

export type CfImageTransformer = {
  transform(transform: ImageTransform): CfImageTransformer;
  draw(image: CfImageSource, options?: ImageDrawOptions): CfImageTransformer;
  output(options: ImageOutputOptions): Promise<CfImageTransformationResult>;
};

export type CfImageTransformationResult = {
  response(options?: ImageTransformationResponseOptions): Promise<Response>;
  contentType(): Promise<string>;
  image(
    options?: ImageTransformationOutputOptions,
  ): Promise<ReadableStream<Uint8Array>>;
  writeTo(file: CfImagesFile): Promise<FileRecord>;
};

export type CfImagesApi = {
  info(
    image: CfImageSource,
    options?: ImageInputOptions,
  ): Promise<ImageInfoResponse>;
  input(image: CfImageSource, options?: ImageInputOptions): CfImageTransformer;
  text(content: string, options: TextOptions): CfImageTransformer;
};

export interface ArtifactToken {
  id?: string;
  plaintext: string;
  expiresAt?: string;
}

export interface ArtifactTokenInfo {
  id: string;
  scope: "read" | "write";
  state: "active" | "expired" | "revoked";
  createdAt: string;
  expiresAt: string;
}

export interface CfArtifactRepoApi {
  createToken(
    scope: "read" | "write",
    ttlSeconds: number,
  ): Promise<ArtifactToken>;
  listTokens(): Promise<{ tokens: ArtifactTokenInfo[]; total: number }>;
  revokeToken(id: string): Promise<boolean>;
  remote(): Promise<string>;
}

export interface CfArtifactsApi {
  create(path: string): Promise<{ created: boolean }>;
  get(path: string): Promise<CfArtifactRepoApi>;
  list(options?: { limit?: number; cursor?: string }): Promise<{
    repos: { path: string }[];
    cursor?: string;
  }>;
  delete(path: string): Promise<never>;
}

export type WebhookEndpointOptions = {
  type: string;
  key: string;
  payload?: Record<string, unknown>;
  headers?: Record<string, string>;
};

export type WebhookEndpoint = {
  url: string;
  secret: string;
};

export type FileRecord = { path: string; contentType: string; size: number };

export type FileHandle = {
  put(input: {
    contentType?: string;
    data: Uint8Array | ArrayBuffer | string;
  }): Promise<FileRecord>;
  bytes(): Promise<Uint8Array>;
  head(): Promise<FileRecord | null>;
  delete(): Promise<void>;
  url(input?: {
    method?: "GET" | "PUT";
    expiresInSeconds?: number;
    createOnly?: boolean;
  }): Promise<{ url: string; expiresAt: string }>;
};

export type EmailSendInput = {
  from: string;
  to?: string | string[];
  cc?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  replyTo?: string;
  inReplyTo?: string;
  references?: string[];
  hops?: number;
  attachments?: { path: string; filename?: string }[];
};

export type FetchRouteRequestMatcher = {
  url?: {
    protocol?: string;
    username?: string;
    password?: string;
    hostname?: string;
    port?: string;
    pathname?: string;
    search?: string;
    hash?: string;
    baseURL?: string;
  };
  headers?: Record<string, string>;
};

export type FetchRouteInput = {
  requestMatcher: FetchRouteRequestMatcher;
  target: ItxExpressionInput;
  authRequirement?: { visitors: "mind-members" } | null;
  priority?: number;
};

export type FetchRouteEntry = {
  fetchRouteName: string;
  requestMatcher: FetchRouteRequestMatcher;
  target: ItxExpression;
  authRequirement: { visitors: "mind-members" } | null;
  priority: number;
  configuredOffset: number;
};

export type RepoFileMode = "100644" | "100755" | "120000";
export type RepoFileChange =
  | { path: string; content: string; mode?: RepoFileMode }
  | { path: string; bytes: Uint8Array | ArrayBuffer; mode?: RepoFileMode }
  | { path: string; delete: true };
export type RepoLogEntry = {
  oid: string;
  message: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  timestamp: number;
  parents: string[];
};
export type RepoCommitResult = {
  commitOid: string | null;
  changedPaths: string[];
};
export type RepoSyncResult = {
  status: "updated" | "up-to-date";
  commitOid: string | null;
  previousOid: string | null;
  keptAs?: string;
};
export type RepoPullResult = Omit<RepoSyncResult, "status"> & { status: RepoSyncResult["status"] | "behind" };
export type RepoHandle = InvokeHandle & {
  tip(): Promise<string | null>;
  readFile(
    path: string,
    options?: { commitOid: string },
  ): Promise<string | null>;
  readBytes(
    path: string,
    options?: { commitOid: string },
  ): Promise<{ data: ReadableStream<Uint8Array>; size: number } | null>;
  modules(options?: {
    commitOid?: string;
    dir?: string;
  }): Promise<Record<string, string>>;
  files(options?: {
    commitOid?: string;
    dir?: string;
    forImporter?: boolean;
  }): Promise<Record<string, string | { base64: string }>>;
  listFiles(options?: { commitOid?: string; oids?: boolean }): Promise<{
    commitOid: string | null;
    paths: string[];
    modes: Record<string, string>;
    oids?: Record<string, string>;
  }>;
  commitFiles(input: {
    message: string;
    changes: RepoFileChange[];
    author?: { name: string; email: string };
    parent?: string | null;
  }): Promise<RepoCommitResult>;
  writeFile(path: string, content: string): Promise<RepoCommitResult>;
  log(options?: { limit?: number; from?: string }): Promise<RepoLogEntry[]>;
  branches(): Promise<{ name: string; commitOid: string }[]>;
  announceTip(): Promise<string | null>;
  origin(): Promise<string | null>;
  setOrigin(url: string | null): Promise<{ origin: string | null }>;
  pull(
    options?: {
      remote?: string;
      force?: boolean;
      ref?: string;
      overLeftover?: boolean;
      check?: boolean;
      exact?: boolean;
    },
    egress?: (request: Request) => Promise<Response>,
  ): Promise<RepoPullResult>;
  push(
    options?: { remote?: string; force?: boolean },
    egress?: (request: Request) => Promise<Response>,
  ): Promise<RepoSyncResult>;
  append(...events: StreamEventInput[]): Promise<StreamEvent[]>;
};

export type SandboxContainerStartOptions = {
  image?: string;
  containerSnapshot?: { id: string };
  entrypoint?: string[];
  env?: Record<string, string>;
  instance?:
    | "lite"
    | "standard-1"
    | "standard-2"
    | "standard-3"
    | "standard-4"
    | { vcpu: number; memoryMib: number; diskMb: number };
  labels?: Record<string, string>;
};

export type SandboxStartOptions = SandboxContainerStartOptions & {
  from?: string;
  egress?: ItxExpressionInput;
};

export type SandboxFileStat = {
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  mode: number;
  uid: number;
  gid: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
};

export type ContainerRootApi = {
  start(
    options?: SandboxContainerStartOptions & { callbackFacet?: string },
  ): Promise<{ image?: string } | null>;
  stop(reason?: string): Promise<void>;
  destroy(reason?: string): Promise<void>;
  erase(): Promise<void>;
  exec(
    command: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      user?: string;
      stdin?: string | Uint8Array;
      timeoutMs?: number;
    },
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>;
  invoke(steps: ItxExpression): Promise<any>;
  snapshotContainer(options?: { name?: string }): Promise<{ id: string; size: number; name?: string }>;
  defaults(env: Record<string, string>): Promise<void>;
  imageOf(name?: string): Promise<string>;
  usedAt(): Promise<number | null>;
  portOpen(port: number): Promise<boolean>;
  getTcpPort(port: number): { fetch(request: Request): Promise<Response> };
};

export type ContextListOptions = {
  search?: string;
  under?: string;
  awake?: boolean;
  limit?: number;
  /** Pages in path order from `''`; without it the rows are the newest first, and not pageable. */
  after?: string;
};

export type ContextActivity = {
  key: string;
  text: string;
  icon?: string;
  url?: string;
  tags?: string[];
  pushedAt?: string;
  expiresAt?: string;
};

export type ContextListing = {
  path: string;
  awake?: { since: number };
  createdAt?: string;
  lastEventAt?: string;
  lastActivityAt?: string;
  eventCount: number;
  eventTypes: Record<string, number>;
  recentTypes: string[];
  processors: string[];
  storageBytes?: number;
  description?: string;
  metadata?: Record<string, unknown>;
  activities?: ContextActivity[];
};

export type SocketHandle = Disposable & {
  send(data: string): void;
  ended(): Promise<string>;
};

export type EntityCollectionApi<Handle> = {
  get(path: string): Handle;
  list(): Promise<{ path: string; createdAt: string }[]>;
  create(path: string): Promise<{ path: string }>;
  delete(path: string): Promise<{ path: string }>;
};

export interface InstalledAppRoots {}

export type ItxSpanAttributes = Record<string, string | number | boolean | undefined>;
export type ItxSpanSpec = { name: string; attributes?: ItxSpanAttributes };
export interface ItxTracingApi {
  startSpan(spec: ItxSpanSpec | readonly ItxSpanSpec[]): Promise<string>;
  updateSpan(
    id: string,
    update: { name?: string; attributes?: ItxSpanAttributes; index?: number },
  ): Promise<void>;
  endSpan(
    id: string,
    finish?: { attributes?: ItxSpanAttributes; errorType?: string; index?: number },
  ): Promise<void>;
}

export type TelemetryRows = {
  rows: Record<string, unknown>[];
  sql: string;
  notice?: string;
  truncated?: true;
  dataset?: TelemetryDataset;
};

export const TELEMETRY_DATASETS = [
  "logs.workersLogs",
  "logs.traces",
  "logs.issues",
  "events.workersInvocations",
  "metrics",
] as const;
export type TelemetryDataset = (typeof TELEMETRY_DATASETS)[number];

export const isTelemetryDatasetQuery = (sql: string) =>
  /\b(?:FROM|JOIN)\s+(?:metrics\b|(?:logs|events)\s*\.)/i.test(sql);

export type IterateContextApiWith<App extends keyof InstalledAppRoots> =
  IterateContextApi & Pick<InstalledAppRoots, App>;

export interface ControlPlaneApi {
  /** Answered by the socket's own end, touching nothing behind it: a page's probe of its line. */
  itxLivenessProbe(): true;
  about(): Promise<{
    controlPlaneHostname: string;
    topology:
      "full-cloudflare" | "external-mind-connects-into-cloudflare-boundary";
    stackKey: unknown;
  }>;
  /** One token, or a list of a person's tokens that open one session together (a visitor's
   *  `itan_` beside a sign-in's): each is proved, and the session ends with the first to end. */
  authenticate(token?: string | string[]): ControlPlaneSessionApi;
  /** Extend a live member socket with a later OAuth token of the same sign-in. */
  renew(token: string): Promise<boolean>;
}

export interface ControlPlaneSessionApi {
  readonly mind: IterateContextApi;
}

/** Options for a live `itx.run(script, options?)` call. */
export type RunOptions = Omit<RunRequested, "code">;

export interface IterateContextApi {
  invoke(call: ItxExpressionInput, ...args: unknown[]): Promise<unknown>;
  cd(path: string): IterateContextApi;
  schedules: {
    set(
      input: ScheduledAppendInput,
      options?: { idempotencyKey?: string },
    ): Promise<ScheduleReceipt>;
    cancel(schedule: ScheduleKey | ScheduleReceipt): Promise<StreamEvent[]>;
    list(): ScheduledAppend[];
    get(key: ScheduleKey): ScheduledAppend | null;
  };
  whoami():
    | {
        mindId?: string;
        path: string;
        mindSlug?: string;
        mindUrl?: string;
        principal?: Principal;
      }
    | Promise<{
        mindId?: string;
        path: string;
        mindSlug?: string;
        mindUrl?: string;
        principal?: Principal;
      }>;
  append(...events: StreamEventInput[]): Promise<StreamEvent[]>;
  appendOffsets(...events: StreamEventInput[]): Promise<number[]>;
  url(target?: { hostname?: string; path?: string }): Promise<string>;
  abort(reason?: string): Promise<StreamEvent>;
  newVersion(reason?: string): Promise<StreamEvent>;
  pruneSettledRuns(input?: {
    afterOffset?: number;
    beforeOffset?: number;
    limit?: number;
    budgetMs?: number;
  }): Promise<{
    deleted: number;
    scanned: number;
    scannedThroughOffset: number;
    atEnd: boolean;
    stoppedBy?: "time" | "size";
    safeBeforeOffset: number;
    heldBy?: string;
    readersNotChecked?: string[];
    dbBytesBefore: number;
    dbBytesAfter: number;
  }>;
  readEvents(
    afterOffset?: number,
    limit?: number,
    options?: ReadEventsOptions,
  ): Promise<StreamPage>;
  waitForEvent(filter?: WaitForEventFilter): Promise<StreamEvent>;
  fetch(request: Request, options?: { signFor: string }): Promise<Response>;
  cache: {
    match(key: string): Promise<{ body: string; contentType: string } | null>;
    put(
      key: string,
      entry: { body: string; contentType: string; maxAge: number },
    ): Promise<{ ok: true }>;
  };
  kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<{ ok: true }>;
    delete(key: string): Promise<{ ok: true }>;
    list(prefix?: string): Promise<{ keys: string[] }>;
  };
  r2: {
    head(key: string): Promise<R2ObjectRecord | null>;
    get(
      key: string,
      options?: { range?: R2Range },
    ): Promise<(R2ObjectRecord & { data: Uint8Array }) | null>;
    put(
      key: string,
      value: ArrayBuffer | ArrayBufferView | string | null,
      options?: {
        httpMetadata?: R2HTTPMetadata;
        customMetadata?: Record<string, string>;
        storageClass?: string;
      },
    ): Promise<R2ObjectRecord>;
    delete(keys: string | string[]): Promise<void>;
    list(options?: {
      limit?: number;
      prefix?: string;
      cursor?: string;
      delimiter?: string;
      startAfter?: string;
      include?: ("httpMetadata" | "customMetadata")[];
    }): Promise<{
      objects: R2ObjectRecord[];
      delimitedPrefixes: string[];
      truncated: boolean;
      cursor?: string;
    }>;
    presign(input: {
      key: string;
      method?: "GET" | "PUT";
      expiresInSeconds?: number;
      recordOn?: string;
      createOnly?: boolean;
    }): Promise<{ url: string; expiresAt: string }>;
  };
  secrets: {
    set(
      path: string,
      material: SecretMaterial | null,
      options: {
        urls: string[];
        refresh?: SecretRefresh;
        merge?: boolean;
        public?: string[];
        proxy?: SecretProxy;
      } & SecretUses,
    ): Promise<{ path: string }>;
    approveMeld(authorizationUrl: string): Promise<void>;
    beginOAuth(
      path: string,
      options: SecretOAuthOptions,
    ): Promise<{ authorizationUrl: string; nonce: string }>;
    oauthResult(
      path: string,
      input: { nonce: string },
    ): Promise<
      | { status: "pending" }
      | {
          status: "complete";
          scopes: string[];
          account?: { id: string; name: string | null };
        }
      | { status: "declined" | "failed"; error: string }
      | { status: "unavailable" }
    >;
    oauthCallbackUrl(): Promise<string>;
    delete(path: string): Promise<{ path: string; revoked?: boolean }>;
    deleteIfProxy(path: string): Promise<{ path: string; deleted: boolean }>;
    describe(
      path: string,
    ): Promise<{ path: string; set: boolean; proxy?: SecretProxy }>;
    list(): Promise<SecretCatalogEntry[]>;
    exportSealed(
      path: string,
      proof: string,
      until: number,
    ): Promise<{ sealed: string }>;
    importSealed(
      path: string,
      cell: string,
      proof: string,
    ): Promise<{ path: string }>;
    refreshGrants(): Promise<
      (
        | { path: string; outcome: "refreshed" | "fresh" }
        | { path: string; outcome: "failed"; error: string; answerLost?: true }
      )[]
    >;
    cloud(origin: string): Promise<{ origin: string; clients: string[] }>;
    collectFromUser(input: CollectSecretInput): Promise<CollectSecretLink>;
    verifyHmac(path: string, input: SecretHmacVerification): Promise<boolean>;
    signHmac(path: string, input: SecretHmacSigning): Promise<string>;
    verifyEquals(
      path: string,
      input: SecretEqualsVerification,
    ): Promise<boolean>;
    generateSigningKey(
      path: string,
      options?: Pick<SecretUses, "statementPaths">,
    ): Promise<{ path: string; publicKey: string; keyId: string }>;
    signStatement(
      path: string,
      input: SecretStatementSigning,
    ): Promise<Envelope>;
    seal(path: string, input: SecretSealing): Promise<string>;
    unseal(path: string, input: SecretUnsealing): Promise<string>;
  };
  fetchRoutes: {
    set(
      fetchRouteName: string,
      route: FetchRouteInput | null,
    ): Promise<{ fetchRouteName: string }>;
    list(): Promise<FetchRouteEntry[]>;
    match(request: {
      url: string;
      headers: Headers | Record<string, string> | [string, string][];
    }): Promise<FetchRouteEntry | null>;
  };
  rewriteRules: {
    list(depth?: number): Promise<RewriteRuleListEntry[]>;
    /** What a script run on this context can spell: `list()` of the context its `itx.run` lands
     *  on (a jail sends it to one of its own), and [] when it lands on none. */
    forScripts(depth?: number): Promise<RewriteRuleListEntry[]>;
    get(match: string): Promise<RewriteRuleListEntry | null>;
    resolve(call: ItxExpressionInput): string[];
  };
  openSocket(
    target: ItxExpressionInput,
    onMessage: (data: string) => void | Promise<void>,
  ): Promise<SocketHandle>;
  facets: {
    get<Facet = unknown>(name: string, spec?: FacetSpec): InvokeHandle & Facet;
    abort(name: string, reason?: string): Promise<StreamEvent>;
    /** While pinned, also spare named live siblings of the same published
     *  module from idle cleanup. They still follow publication changes. */
    pin(name: string, pinned: boolean, keepWarm?: readonly string[]): Promise<void>;
  };
  subscriptions: {
    list(): SubscriptionListEntry[];
    get(name: string): SubscriptionListEntry | null;
  };
  rpcStubs: {
    get(rpcStubKey: string): InvokeHandle;
    /** Bind one public receipt from provide or a platform lend-connected fact. A replacement
     *  ends this binding. A pager redial of the same registration keeps it. */
    bind(rpcStubKey: string, registration: string): Promise<Disposable & {
      readonly target: InvokeHandle;
      ended(): Promise<void>;
      close(): Promise<void>;
    }>;
    list(): string[];
    lend(
      rpcStubKey: string,
      stub: unknown,
    ): Promise<{ [Symbol.dispose](): void; lendEnded(): Promise<LendEnd> }>;
  };
  contexts: {
    list(options?: ContextListOptions): Promise<ContextListing[]>;
  };
  processors: {
    enable(
      name: string,
      spec?:
        | (FacetSpec & {
            consumes?: string[];
            personAppends?: PersonAppendRule[];
          })
        | { consumes?: string[]; personAppends?: PersonAppendRule[] }
        | RepoFacetRef,
    ): Promise<{ name: string }>;
    /** Install a repo processor only if no subscription owns this name. */
    enableIfAbsent(name: string, spec: RepoFacetRef): Promise<{ name: string; enabled: boolean }>;
    disable(name: string): Promise<void>;
    list(): SubscriptionListEntry[];
    claim(name: string, at: number | null): Promise<void>;
  };
  workers: {
    get(spec: {
      source: WorkerSource;
      cacheKey?: string;
      mainModule?: string;
      className?: string;
      props?: unknown;
    }): InvokeHandle & {
      fetchAsVisitor(request: Request): Promise<Response>;
      keepCode(): Promise<{ modules: "resolved-memo" | "transformed"; ms: number; shared?: true }>;
    };
  };
  minds: {
    get(
      domain: string,
    ): InvokeHandle & { fetch(request: Request): Promise<Response> };
  };
  subscribe(input: {
    name?: string;
    target:
      | ItxExpressionInput
      | ((events: unknown[], range: unknown) => void)
      | EventCopyTarget
      | null;
    consumes?: string[];
    afterOffset?: number;
    ordered?: false;
    filter?: string;
  }): Promise<{
    [Symbol.dispose](): void;
    lendEnded(): Promise<LendEnd>;
    headOffset?: number;
  }>;
  provide(
    match: ItxExpressionInput,
    target: unknown,
    options?: {
      description?: string;
      typescript?: string;
      fetchRoute?: Omit<FetchRouteInput, "target"> & { fetchRouteName: string };
      onlyFromItself?: true;
      /** A live root lend at itx.<name> requires a member or scoped key grant.
       * The lowercase kind (1–32 characters, e.g. "custom") identifies the provider for discovery. */
      gadget?: string;
      presentation?: GadgetPresentation;
    },
  ): Promise<{
    [Symbol.dispose](): void;
    lendEnded(): Promise<LendEnd>;
    /** Public receipt for a registered lend, distinct from the private pager identity. */
    readonly registration?: string;
  }>;
  /** Execute a confined script directly over live RPC, returning native supported RPC values
   *  (`Uint8Array`, `ReadableStream`, `Blob` when supported, callbacks/`RpcTarget`s, or plain data)
   *  without JSON roundtrips or event-log settlement. Durable offline runs use
   *  `events.iterate.com/itx/run-requested` -> `events.iterate.com/itx/run-settled` with
   *  JSON-persistable results only.
   *
   *  The raw function receives `(itx, origin)` when the caller supplies provenance.
   *  `origin` and `environment` are caller data, never proof of identity. */
  run(script: string, options?: RunOptions): Promise<unknown>;
  repos: EntityCollectionApi<RepoHandle>;
  container: ContainerRootApi;
  ai: ItxAiApi;
  browser: CfBrowserApi;
  cfArtifacts: CfArtifactsApi;
  git: {
    commitFiles(input: {
      remote: string;
      message: string;
      changes: RepoFileChange[];
      author?: { name: string; email: string };
    }): Promise<{ commitOid: string; parent: string; changedPaths: string[] }>;
  };
  files: {
    get(path: string): InvokeHandle & FileHandle;
    list(prefix?: string): Promise<FileRecord[]>;
  };
  telemetry: {
    query(sql: string, options?: { hours?: number }): Promise<TelemetryRows>;
  };
  tracing: ItxTracingApi;
  members: {
    has(email: string): Promise<boolean>;
    list(): Promise<{ userId: string; email: string }[]>;
  };
  email: {
    send(input: EmailSendInput): Promise<StreamEvent>;
  };
  approvals: {
    rules(): Promise<{ locked: boolean; rules: ActRule[] }>;
    waiting(): Promise<WaitingApprovals>;
    setRules(rules: ActRule[]): Promise<ActRule[]>;
    propose(
      rule:
        | ActRule
        | {
            secret: string;
            methods: string[];
            hosts: string[];
            jsonStrings?: string[];
            freePaths?: string[];
          },
    ): Promise<{ id: string; signAt: string }>;
    proposeStatement(input: {
      path: string;
      type: string;
      payload?: Record<string, unknown>;
      signerEmail?: string;
      next?: string;
    }): Promise<{ draft: string; signAt: string; expires: number }>;
  };
  webhooks: {
    endpoint(options: WebhookEndpointOptions): Promise<WebhookEndpoint>;
  };
  tickets: {
    create(options?: GoldenTicketCreateOptions): Promise<GoldenTicketCreated>;
    list(): Promise<GoldenTicketSummary[]>;
    revoke(id: string): Promise<{ ok: true }>;
  };
}
