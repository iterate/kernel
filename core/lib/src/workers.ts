import type { ActRule, GateAnswer } from "./acts.ts";
import type {
  ControlPlaneSessionApi,
  SecretBodyField,
  SecretOperation,
  SecretProxy,
  SecretRefresh,
  StackClientName,
  TelemetryRows,
} from "./api.ts";
import type { Facts } from "./facts.ts";
import type { Lender, Principal, SignInMethod } from "./principal.ts";
import type { Envelope, Statement } from "./signed.ts";
import type { StreamEvent, StreamEventInput } from "./stream/processor.ts";

export type ApiCaller = { principal: Principal; grant?: string } | { lender: Lender };

export interface MindTarget {
  fetch(request: Request): Promise<Response>;
  api(who: ApiCaller): unknown;
  append(path: string, events: StreamEventInput[], fromAuth?: boolean): Promise<void>;
  receiveEmail(mail: ReceivedEmail): Promise<{ offset: number } | void>;
  emailForwardRequest(wait: {
    raw: string;
    afterOffset?: number;
    timeoutMs: number;
  }): Promise<{ offset: number; to: unknown; origin: string } | null>;
  emailForwardClaim(claim: {
    raw: string;
    to: string;
    owner: string;
    release?: true;
  }): Promise<boolean>;
  runAct(held: { digest: string; text: string; from?: string }): Promise<void>;
}

export type TokenIdentity = {
  principal: Principal;
  grant: string;
  expiresAt: number;
  member: boolean;
  method?: SignInMethod;
  name?: string;
  mind?: { id: string; hostname: string; userId: string };
  provide?: string;
};

export interface Door {
  fetch(request: Request): Promise<Response>;
  secret: SecretCall;
  listSecrets: SecretsService["listSecrets"];
  cloud: SecretsService["cloud"];
  hasStackClient: SecretsService["hasStackClient"];
  refreshGrants: SecretsService["refreshGrants"];
  sendEmail(
    message: OutboundEmail,
    options?: { wait?: boolean; from?: string; byConfig?: boolean },
  ): Promise<EmailOutcome>;
  act: SecretsService["act"];
  actRules: SecretsService["actRules"];
  setActRules: SecretsService["setActRules"];
  proposeActRule: SecretsService["proposeActRule"];
  isMember(email: string): Promise<boolean>;
  memberList: AuthService["memberList"];
  proposeStatement: AuthService["proposeStatement"];
  signForMind(
    input: Parameters<AuthService["sign"]>[0] & { mind: string },
  ): ReturnType<AuthService["sign"]>;
  fetchForMind(signFor: string, request: Request): Promise<Response>;
  queryTelemetry: TelemetryService["query"];
  sendEvents(events: StreamEvent[]): Promise<void>;
  writeMetrics(points: MetricPoint[]): Promise<void>;
}

export type MetricPoint = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

export type TelemetryRefusal = { refused: { code: "INVALID_INPUT"; message: string } };

export interface TelemetryService {
  query(sql: string, hours?: number): Promise<TelemetryRows | TelemetryRefusal>;
  sendEvents(events: StreamEvent[]): Promise<void>;
  writeMetrics(points: MetricPoint[]): Promise<void>;
}

export interface ControlPlaneSession extends ControlPlaneSessionApi {
  provideExternalMind(connect: (door: Door) => MindTarget): void;
  provideEgressGateway(input?: {
    link?: string;
  }): Promise<{ url: string; link: string; ticket?: string; until: number }>;
}

export interface EgressGatewayProviders {
  lease(provider: {
    mind: string;
    key: string;
    link?: string;
    until: number;
  }): Promise<{ link: string; ticket?: string }>;
  fetch(dial: Request): Promise<Response>;
}

export const MIND_TAKEN_OVER_CLOSE_CODE = 4001;

export interface AuthService {
  fetch(request: Request): Promise<Response>;
  whoIs(token: string, resource: string): Promise<TokenIdentity | null>;
  hostClient(host: string): Promise<string>;
  hostSession(input: {
    code: string;
    verifier: string;
    origin: string;
  }): Promise<{ token: string; expiresIn: number } | null>;
  guestSession(input: { origin: string; address: string | null }): Promise<
    | { token: string; expiresIn: number; facts: Facts }
    | { refused: "host" | "rate" | "session-rate"; facts: Facts }
  >;
  isMember(email: string): Promise<boolean>;
  memberList(): Promise<{ userId: string; email: string }[]>;
  browserSession(cookie: string | null): Promise<{
    userId: string;
    email: string;
    member: boolean;
    method: SignInMethod;
    expiresAt: number;
  } | null>;
  identityLog(hostname: string, after: string | null): Promise<Response>;
  identityFactsToDeliver(): Promise<IdentityFact[]>;
  identityFactsDelivered(ids: string[]): Promise<void>;
  verify(envelope: Envelope): Promise<Verified>;
  sign(input: {
    mind?: string;
    path: string;
    type: string;
    payload?: Record<string, unknown>;
    about?: string[];
    expiresInSeconds?: number;
  }): Promise<Envelope>;
  mindOfSignedRequest(input: {
    statement: string;
    method: string;
    url: string;
  }): Promise<
    | { principal: { actor: string; kind: "mind"; hostname: string }; expiresAt: number }
    | { refused: string }
  >;
  mindOfToken(
    token: string,
  ): Promise<{
    principal: { actor: string; kind: "mind"; hostname: string };
    expiresAt: number;
  } | null>;
  proposeStatement(input: {
    path: string;
    type: string;
    payload?: Record<string, unknown>;
    from?: string;
    by?: ProposedBy;
    signerEmail?: string;
    next?: string;
  }): Promise<{ draft: string; signAt: string; expires: number }>;
}

export type ProposedBy =
  | { kind: "member"; email?: string }
  | { kind: "person"; email: string }
  | { kind: "guest"; name: string }
  | { kind: "mind"; hostname: string }
  | { kind: "code" };

export type IdentityFact = { id: string; mind?: string; event: StreamEventInput };

export type Verified =
  | {
      signer: {
        principal: Principal;
        key: string;
        label: string;
        member: boolean;
        userVerified?: boolean;
      };
      statement: Statement;
    }
  | { refused: string };

export const HOST_SESSION_PREFIX = "/.iterate/";

export const HOST_CODE_BEGIN_PATH = `${HOST_SESSION_PREFIX}host-code/begin`;
export const HOST_CODE_PATH = `${HOST_SESSION_PREFIX}host-code`;
export const ISSUER_HOST_CODE_PATH = "/host-code";
export const GUEST_SESSION_PATH = `${HOST_SESSION_PREFIX}guest`;

export type SecretAnswer<T> = { result: T; facts: Facts };

export type SecretRefusal = {
  refused: { code: "FORBIDDEN" | "SECRET_NOT_SET"; message: string };
  facts: Facts;
};

export type GrantRefreshed =
  | { path: string; outcome: "refreshed" | "fresh" }
  | { path: string; outcome: "failed"; error: string; answerLost?: true };

export type GrantsRefreshed = { grants: GrantRefreshed[]; next?: string };

export type SecretDescription = {
  path: string;
  set: boolean;
  urls?: string[];
  refresh?: SecretRefresh["kind"];
  cloud?: string;
  cloudOrigin?: string;
  public?: Record<string, string>;
  placement?: "header" | "url";
  operations?: SecretOperation[];
  lendTo?: string[] | null;
  statementPaths?: string[];
  bodyFields?: SecretBodyField[];
  reason?: string;
  proxy?: SecretProxy;
  byProxy?: true;
  unreadable?: string;
};

export type SecretOAuthResult =
  | { status: "pending" }
  | { status: "complete"; scopes: string[]; account?: { id: string; name: string | null } }
  | { status: "declined" | "failed"; error: string }
  | { status: "unavailable" };

export type SecretVerbs = {
  set: { input: unknown; answer: SecretAnswer<{ path: string }> };
  delete: { input: undefined; answer: SecretAnswer<{ path: string }> };
  deleteIfProxy: { input: undefined; answer: SecretAnswer<{ path: string; deleted: boolean }> };
  describe: { input: undefined; answer: SecretDescription };
  importSealed: { input: { cell: string; proof: string }; answer: SecretAnswer<{ path: string }> };
  exportSealed: {
    input: { proof: string; until: number };
    answer: SecretAnswer<{ sealed: string }>;
  };
  beginOAuth: {
    input: unknown;
    answer: SecretAnswer<{ authorizationUrl: string; nonce: string }> | SecretRefusal;
  };
  oauthResult: { input: { nonce: string }; answer: SecretOAuthResult };
  collectFromUser: { input: unknown; answer: { path: string; url: string } };
  signHmac: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  verifyHmac: { input: unknown; answer: SecretAnswer<boolean> | SecretRefusal };
  verifyEquals: { input: unknown; answer: SecretAnswer<boolean> | SecretRefusal };
  deriveSharedSecret: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  publicKeyOf: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  signWithKey: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  signStatement: { input: unknown; answer: SecretAnswer<Envelope> | SecretRefusal };
  seal: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  unseal: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  generateSigningKey: {
    input: unknown;
    answer: SecretAnswer<{ path: string; publicKey: string; keyId: string }>;
  };
};

export type SecretVerb = keyof SecretVerbs;

export type SecretCall = <V extends SecretVerb>(
  path: string,
  verb: V,
  input: SecretVerbs[V]["input"],
) => Promise<SecretVerbs[V]["answer"]>;

export interface SecretsService {
  fetch(request: Request): Promise<Response>;
  secret: SecretCall;
  listSecrets(): Promise<SecretDescription[]>;
  cloud(origin: string): Promise<{ origin: string; clients: string[] }>;
  hasStackClient(name: StackClientName["stack"]): Promise<boolean>;
  refreshGrants(after?: string): Promise<SecretAnswer<GrantsRefreshed>>;
  act(input: {
    text: string;
    from?: string;
    wait?: boolean;
    byConfig?: boolean;
  }): Promise<GateAnswer>;
  approvedAct(digest: string): Promise<{ digest: string; text: string; from?: string } | null>;
  actNotDone(digest: string): Promise<void>;
  setActRules(input: { rules: unknown; from: string }): Promise<{ rules: ActRule[]; facts: Facts }>;
  proposeActRule(input: { rule: unknown; from?: string }): Promise<{ id: string; facts: Facts }>;
  actRules(): Promise<{ locked: boolean; rules: ActRule[] }>;
}

export type OutboundEmail = {
  from: { email: string; name: string };
  to: string[];
  cc: string[];
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  attachments: { filename: string; contentType: string; content: Uint8Array; path?: string }[];
};

export type EmailOutcome =
  | { sent: true; messageId: string }
  | {
      sent: false;
      error: string;
      code?: string;
      gate?: Exclude<GateAnswer, { state: "free" | "go" }>;
    };

export type ReceivedEmail = {
  events: StreamEventInput[];
  files: { path: string; contentType: string; size: number; data: ReadableStream<Uint8Array> }[];
};
