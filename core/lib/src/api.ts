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
import type { ActRule } from "./acts.ts";
import type { Principal } from "./principal.ts";
import type { Envelope } from "./signed.ts";
import type { StreamEvent, StreamEventInput } from "./stream/processor.ts";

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

export type RewriteRuleConfigured = {
  match: ItxExpressionInput;
  target: ItxExpressionInput | null;
  description?: string;
  lentBy?: string;
};

export type RewriteRuleListEntry = {
  match: string;
  target: string | null;
  description?: string;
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

export type RepoFacetRef = { repo: string; facet: string; commitOid?: string };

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

export type StackClientName = { stack: "cloudflare" };

export const CLOUDFLARE_READ_SCOPES = [
  "access-acct.read",
  "access-app.read",
  "access-audit-log.read",
  "access-certificate.read",
  "access-custom-page.read",
  "access-device-posture.read",
  "access-group.read",
  "access-idp.read",
  "access-key.read",
  "access-org.read",
  "access-policy-test.read",
  "access-policy.read",
  "access-population.read",
  "access-saml-certificate.read",
  "access-scim-log.read",
  "access-service-token.read",
  "access-ssh-auditing.read",
  "access-tag.read",
  "access-users.read",
  "access.read",
  "account-analytics.read",
  "account-api-gateway.read",
  "account-custom-asset.read",
  "account-custom-error-rules.read",
  "account-custom-pages.read",
  "account-disable-esc.read",
  "account-dns-settings.read",
  "account-firewall-access-rules.read",
  "account-logs.read",
  "account-rule-lists.read",
  "account-rulesets.read",
  "account-security-center-insights.read",
  "account-security-center-partner-integrations.read",
  "account-settings.read",
  "account-ssl-and-certificates.read",
  "account-waf.read",
  "account-waiting-rooms.read",
  "address-maps.read",
  "agw.read",
  "ai-model.read",
  "ai-search.metadata_read",
  "ai-search.read",
  "ai.read",
  "aiaudit.read",
  "aig.metadata_read",
  "aig.read",
  "analytics.read",
  "api-gateway.read",
  "argotunnel.read",
  "artifacts.read",
  "bot-management-feedback.read",
  "bot-management.read",
  "browser-rendering.read",
  "cache-settings.read",
  "calls.read",
  "casb.read",
  "cf-agents.read",
  "cfspeed.read",
  "challenge-widgets.read",
  "chinanetwork-steering.read",
  "cloud-connector.read",
  "cloud-email-security.read",
  "cloudchamber.read",
  "cloudforce-one.read",
  "config-settings.read",
  "connectivity-directory.read",
  "constellation.read",
  "containers.read",
  "custom-errors.read",
  "custom-pages.read",
  "cws.read",
  "d1.metadata_read",
  "d1.read",
  "ddos-botnet-feed.read",
  "ddos-protection.read",
  "dls.read",
  "dns-firewall.read",
  "dns-view.read",
  "dns.read",
  "domain-page-shield.read",
  "dynamic-redirect.read",
  "email-routing-account-rule.read",
  "email-routing-address.read",
  "email-routing-rule.read",
  "email-routing-suppression.read",
  "email-security-dmarcreports.read",
  "email-sending.read",
  "fbm.read",
  "field-extractor.read",
  "firewall-for-ai.read",
  "firewall-services.read",
  "flagship.read",
  "fraud-detection-pii.read",
  "fraud-detection.read",
  "fraud-feedback.read",
  "healthcheck.read",
  "http-applications.read",
  "http-ddos-managed-ruleset.read",
  "images.metadata_read",
  "images.read",
  "intel.read",
  "iot.read",
  "ip-prefix-bgp-on-demand.read",
  "ip-prefix.read",
  "k2.read",
  "l4-ddos-managed-ruleset.read",
  "load-balancers-account.read",
  "load-balancers.read",
  "load-balancing-monitors-and-pools.read",
  "logs.read",
  "magic-firewall.read",
  "magic-transit.read",
  "magic-wan.read",
  "managed-headers.read",
  "mass-url-redirects.read",
  "mcp-portals.read",
  "memberships.read",
  "messaging.metadata_read",
  "messaging.read",
  "moq.read",
  "notifications.read",
  "origin.read",
  "page-rules.read",
  "page-shield.read",
  "page.read",
  "pages.metadata_read",
  "payments-gateway.read",
  "pcaps-api.read",
  "pipelines.read",
  "precursor.read",
  "pubsub.read",
  "query-cache.read",
  "queues.metadata_read",
  "queues.read",
  "r2-catalog-sql.read",
  "r2-catalog.read",
  "radar.read",
  "rag.read",
  "realtime.read",
  "registrar-domains.read",
  "registrar-sandbox-domains.read",
  "reports-application-security-report.read",
  "request-tracer.read",
  "resource-library.read",
  "resource-sharing.read",
  "response-compression.read",
  "sanitize.read",
  "secrets-store.read",
  "select-configuration.read",
  "snippets.read",
  "ssl-and-certificates.read",
  "stream.metadata_read",
  "stream.read",
  "tag.read",
  "teams-cds-compute-account.read",
  "teams-connector-cloudflared.monitoring",
  "teams-connector-cloudflared.read",
  "teams-connector-warp.read",
  "teams-connectors.read",
  "teams-dex.read",
  "teams-networks.read",
  "teams-pii.read",
  "teams-resilience.read",
  "teams.read",
  "teams.report",
  "transform-rules.read",
  "trust-and-safety.read",
  "url-scanner.read",
  "user-details.read",
  "vectorize.read",
  "waiting-rooms.read",
  "web3-hostnames.read",
  "websearch.metadata_read",
  "websearch.read",
  "workers-ci.read",
  "workers-kv-storage.metadata_read",
  "workers-kv-storage.read",
  "workers-observability.read",
  "workers-r2-bucket-item.read",
  "workers-r2.metadata_read",
  "workers-r2.read",
  "workers-routes.read",
  "workers-scripts.metadata_read",
  "workers-scripts.read",
  "workers-tail.read",
  "workers_ai.metadata_read",
  "zaraz.read",
  "zone-access.read",
  "zone-custom-asset.read",
  "zone-disable-esc.read",
  "zone-dns-settings.read",
  "zone-observability.read",
  "zone-security-center-insights.read",
  "zone-security-center-partner-assets.read",
  "zone-settings.read",
  "zone-transform-rules.read",
  "zone-versioning.read",
  "zone-waf.read",
  "zone.read",
] as const;

export type SecretRefresh =
  | {
      kind: "oauth-refresh-token";
      tokenEndpoint: string;
      clientAuth?: ClientAuth;
      grantedWithin?: string[];
      resource?: string;
      client?:
        { platform: IntegrationProvider } | CloudClientName | StackClientName;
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

export type McpConnectOptions = { headers?: Record<string, string> };

export type McpServerInfo = {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
};

export type McpTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  _meta?: Record<string, unknown>;
};

export type McpToolResult = {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  task?: McpTask;
};

export type McpTask = {
  taskId: string;
  status: "working" | "input_required" | "completed" | "cancelled" | "failed";
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
  result?: unknown;
  error?: unknown;
  inputRequests?: unknown;
};

export type McpResourceContents = {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
};

export type McpSkill = {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
  _meta?: Record<string, unknown>;
};

export type McpSkillFile = {
  server: string;
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  verified: boolean;
};

export type McpEvent = {
  name: string;
  description?: string;
  delivery: string[];
  inputSchema?: unknown;
  payloadSchema?: unknown;
};

export type McpEventOccurrence = {
  eventId: string;
  name: string;
  timestamp: string;
  data: unknown;
  cursor?: string | null;
};

export type McpSubscription = {
  id: string;
  refreshBefore: string | null;
  cursor?: string | null;
  truncated?: boolean;
  deliveryStatus?: Record<string, unknown>;
  notRenewed?: string;
};

export interface McpConnectionApi {
  serverInfo(): McpServerInfo;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  callToolResult(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpToolResult>;
  getTask(taskId: string): Promise<McpTask>;
  cancelTask(taskId: string): Promise<void>;
  followTask(follow: {
    taskId: string;
    tool?: string;
    since?: number;
    waitMs?: number;
    claim?: number;
  }): Promise<{ taskId: string; status: McpTask["status"] | "lost" }>;
  readResource(uri: string): Promise<{ contents: McpResourceContents[] }>;
  listSkills(): Promise<McpSkill[]>;
  getSkill(uri: string): Promise<McpSkill>;
  readSkill(uri: string, file?: string): Promise<McpSkillFile>;
  listEvents(): Promise<McpEvent[]>;
  subscribe(
    name: string,
    args?: Record<string, unknown>,
    options?: { cursor?: string; claim?: number },
  ): Promise<McpSubscription>;
  unsubscribe(name: string, args?: Record<string, unknown>): Promise<void>;
  pollEvents(
    name: string,
    args?: Record<string, unknown>,
    options?: { cursor?: string; maxEvents?: number },
  ): Promise<{
    events: McpEventOccurrence[];
    cursor?: string | null;
    truncated?: boolean;
    hasMore?: boolean;
    nextPollMs?: number;
  }>;
  close(): Promise<void>;
}

export type CapnwebConnectOptions = {
  headers?: Record<string, string>;
  transport?: "websocket" | "batch";
  keep?: boolean;
};

export type CapnwebConnectionApi = InvokeHandle & { close(): void };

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
  pull(options?: {
    remote?: string;
    force?: boolean;
    ref?: string;
    overLeftover?: boolean;
  }): Promise<RepoSyncResult>;
  push(options?: { remote?: string; force?: boolean }): Promise<RepoSyncResult>;
  append(...events: StreamEventInput[]): Promise<StreamEvent[]>;
};

export type SandboxSnapshot = { id: string; size: number; name?: string };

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

export type SandboxFilesApi = {
  read(path: string): Promise<ReadableStream<Uint8Array>>;
  write(
    path: string,
    content: string | Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
  ): Promise<void>;
  stat(path: string): Promise<SandboxFileStat>;
  lstat(path: string): Promise<SandboxFileStat>;
  readDirectory(
    path: string,
  ): Promise<{ name: string; type: SandboxFileStat["type"] }[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rename(source: string, destination: string): Promise<void>;
  remove(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
};

export type SandboxContainerApi = InvokeHandle & {
  readonly running: Promise<boolean>;
  readonly images: Promise<Record<string, string>>;
  start(options?: SandboxContainerStartOptions): Promise<void>;
  monitor(): Promise<void>;
  destroy(reason?: string): Promise<void>;
  signal(signo: number): Promise<void>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  snapshotContainer(options?: { name?: string }): Promise<SandboxSnapshot>;
  inspect(): Promise<{ image: string; labels: Record<string, string> } | null>;
  invoke(steps: ItxExpression): Promise<any>;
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
  snapshotContainer(options?: { name?: string }): Promise<SandboxSnapshot>;
  defaults(env: Record<string, string>): Promise<void>;
  imageOf(name?: string): Promise<string>;
  usedAt(): Promise<number | null>;
  portOpen(port: number): Promise<boolean>;
  getTcpPort(port: number): { fetch(request: Request): Promise<Response> };
};

export type SandboxHandle = InvokeHandle & {
  start(options?: SandboxStartOptions): Promise<void>;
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
  startJob(
    command: string[],
    options?: {
      key?: string;
      cwd?: string;
      env?: Record<string, string>;
      user?: string;
    },
  ): Promise<{ job: string; key?: string; log: string; exitFile: string }>;
  files: SandboxFilesApi;
  container: SandboxContainerApi;
  exposePort(
    port: number,
    options: { name: string; command?: string[]; public?: boolean },
  ): Promise<{ port: number; name: string; url: string; public: boolean }>;
  unexposePort(port: number): Promise<{ port: number; name: string | null }>;
  getExposedPorts(): Promise<
    {
      port: number;
      name: string;
      url: string;
      public: boolean;
      command?: string[];
    }[]
  >;
  configure(settings: {
    idleAfterMs?: number;
  }): Promise<{ idleAfterMs: number }>;
  append(...events: StreamEventInput[]): Promise<StreamEvent[]>;
};

export type ContextListOptions = {
  search?: string;
  under?: string;
  awake?: boolean;
  limit?: number;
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

export type CatalogOrder = "active" | "created" | "path";

export type CatalogQuery = {
  where?: Record<string, string | number | boolean>;
  under?: string;
  childrenOf?: string;
  order?: CatalogOrder;
  limit?: number;
  keys?: string[];
  awake?: true;
};

export type CatalogRow = Omit<ContextListing, "awake" | "activities"> & {
  activeMs: number;
  createdMs: number;
  rev: number;
};

export type CatalogFieldsRow = { path: string } & Partial<
  Omit<CatalogRow & CatalogAwakeRow, "path">
>;

export type CatalogAwakeRow = {
  path: string;
  since: number;
  activities?: ContextActivity[];
};

export type CatalogCursor = {
  gen: string;
  rev: number;
  q: string;
  bound?: [at: number, path: string] | null;
  have?: string[];
};

export type CatalogFrame<Row = CatalogRow> = {
  gen: string;
  rev: number;
  more?: true;
} & (
  | { type: "reset"; q: string; full: boolean; rows: Row[] }
  | { type: "resume"; q: string; full: boolean; ids: string[]; rows: Row[] }
  | { type: "change"; from: number; del: string[]; rows: Row[] }
);

export type CatalogStatusFrame = {
  type: "status";
  catalog: "redialing";
  gen: string;
  rev: number;
  since: number;
  dials: number;
  failure?: string;
};

export type CatalogWatches = {
  active: boolean;
  gen: string;
  rev: number;
  rows: number;
  sockets: number;
  awake: number;
  windows: {
    query: string;
    size: number;
    bound: [at: number, path: string] | null;
    rev: number;
    watchers: number;
  }[];
  owed: number;
  counters: Record<string, number>;
  faults?: string[];
  plans?: Record<string, string[]>;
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
  about(): Promise<{
    controlPlaneHostname: string;
    topology:
      "full-cloudflare" | "external-mind-connects-into-cloudflare-boundary";
    stackKey: unknown;
  }>;
  authenticate(token?: string): ControlPlaneSessionApi;
}

export interface ControlPlaneSessionApi {
  readonly mind: IterateContextApi;
}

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
    delete(path: string): Promise<{ path: string }>;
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
    hasStackClient(name: StackClientName["stack"]): Promise<boolean>;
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
    pin(name: string, pinned: boolean): Promise<void>;
  };
  subscriptions: {
    list(): SubscriptionListEntry[];
    get(name: string): SubscriptionListEntry | null;
  };
  rpcStubs: {
    get(rpcStubKey: string): InvokeHandle;
    list(): string[];
    lend(
      rpcStubKey: string,
      stub: unknown,
    ): Promise<{ [Symbol.dispose](): void; lendEnded(): Promise<string> }>;
  };
  contexts: {
    list(options?: ContextListOptions): Promise<ContextListing[]>;
    watch<
      Query extends CatalogQuery,
      Fields extends readonly string[] | undefined = undefined,
      Status extends true | undefined = undefined,
    >(
      query: Query,
      onFrame: (
        frame:
          | CatalogFrame<
              Fields extends readonly string[]
                ? CatalogFieldsRow
                : Query extends { awake: true }
                  ? CatalogAwakeRow
                  : CatalogRow
            >
          | (Status extends true ? CatalogStatusFrame : never),
      ) => void,
      options?: { cursor?: CatalogCursor; fields?: Fields; group?: string; status?: Status },
    ): Promise<{ ended(): Promise<string>; [Symbol.dispose](): void }>;
    watches(options?: {
      verify?: boolean;
      plans?: boolean;
    }): Promise<CatalogWatches>;
  };
  processors: {
    enable(
      name: string,
      spec?:
        | (FacetSpec & { consumes?: string[]; personAppends?: PersonAppendRule[] })
        | { consumes?: string[]; personAppends?: PersonAppendRule[] }
        | RepoFacetRef,
    ): Promise<{ name: string }>;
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
    lendEnded(): Promise<string>;
    headOffset?: number;
  }>;
  provide(
    match: ItxExpressionInput,
    target: unknown,
    options?: {
      description?: string;
      fetchRoute?: Omit<FetchRouteInput, "target"> & { fetchRouteName: string };
      onlyFromItself?: true;
      device?: true;
    },
  ): Promise<{ [Symbol.dispose](): void; lendEnded(): Promise<string> }>;
  run(script: string, options?: { turn?: string; session?: string }): Promise<unknown>;
  repos: EntityCollectionApi<RepoHandle>;
  sandboxes: EntityCollectionApi<SandboxHandle>;
  container: ContainerRootApi;
  ai: ItxAiApi;
  browser: CfBrowserApi;
  images: CfImagesApi;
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
  connectToMcp(
    url: string,
    options?: McpConnectOptions,
  ): Promise<McpConnectionApi>;
  connectToCapnweb(
    url: string,
    options?: CapnwebConnectOptions,
  ): Promise<CapnwebConnectionApi>;
}
