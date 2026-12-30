import type { ActRule, GateAnswer, WaitingApprovals } from "./acts.ts";
import type {
  ControlPlaneSessionApi,
  GoldenTicket,
  SecretBodyField,
  SecretOperation,
  SecretProxy,
  SecretRefresh,
  TelemetryRows,
} from "./api.ts";
import type { Facts } from "./facts.ts";
import type { Lender, Person, Principal, SignInMethod } from "./principal.ts";
import type { Proof } from "./proof.ts";
import type { Envelope, Statement } from "./signed.ts";
import type { StreamEvent, StreamEventInput } from "./stream/processor.ts";

/** A person (or anonymous visitor, `person: null`) reaching the mind through `PersonRoot`:
 *  `member` says whether they are a member of this mind, and `via` is the verified origin hostname
 *  they dialled from (or null when unverified/none). */
export type PersonApiCaller = {
  person: Person | null;
  member: boolean;
  via: string | null;
  browserId?: string;
  ticket?: GoldenTicket;
  proofs?: readonly Proof[];
};

export type ApiCaller =
  | { principal: Principal; grant?: string }
  | { lender: Lender }
  | PersonApiCaller;

export interface MindTarget {
  fetch(request: Request): Promise<Response>;
  api(who: ApiCaller): unknown;
  verifyTicketSession?(
    token: string,
  ): Promise<{ person: Person; ticket: GoldenTicket; endsAt: number } | null>;
  verifyAnonymousSession?(
    token: string,
  ): Promise<{ person: Person; browserId: string; via: string; endsAt: number } | null>;
  append(path: string, events: StreamEventInput[], fromAuth?: boolean): Promise<void>;
  arriveEmail(
    mail: ArrivedEmail,
  ): Promise<{ offset?: number; forwardTo: string[]; alreadyForwarded: string[] }>;
  emailForwardRequest(wait: {
    raw: string;
    afterOffset?: number;
    timeoutMs: number;
  }): Promise<{ offset: number; to: unknown; origin: string; byConfig?: true } | null>;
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
  /** The member who enrolled a scoped key, never its acting principal. */
  approvedBy?: string;
};

export interface Door {
  fetch(request: Request): Promise<Response>;
  secret: SecretCall;
  listSecrets: SecretsService["listSecrets"];
  cloud: SecretsService["cloud"];
  approveMeld: AuthService["approveMeld"];
  refreshGrants: SecretsService["refreshGrants"];
  sendEmail(
    message: OutboundEmail,
    options?: { wait?: boolean; from?: string; byConfig?: boolean },
  ): Promise<EmailOutcome>;
  actRules: SecretsService["actRules"];
  waitingApprovals: SecretsService["waitingApprovals"];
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

// Analytics Engine limits a sampling key to 96 UTF-8 bytes. Keep the full path
// in blob2 for queries. Only the sampling bucket needs a shorter substitute.
export function metricPathIndex(path: string): string {
  if (path.length <= 32) return path;
  const bytes = new TextEncoder().encode(path);
  if (bytes.length <= 96) return path;
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
  return "path-" + (hash >>> 0).toString(36);
}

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
  approveMeld(request: string): Promise<void>;
  fetch(request: Request): Promise<Response>;
  whoIs(token: string, resource: string): Promise<TokenIdentity | null>;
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
  delete: { input: undefined; answer: SecretAnswer<{ path: string; revoked?: boolean }> };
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
  oauthResult: { input: { nonce: string }; answer: SecretAnswer<SecretOAuthResult> };
  collectFromUser: { input: unknown; answer: { path: string; url: string } };
  signHmac: { input: unknown; answer: SecretAnswer<string> | SecretRefusal };
  verifyHmac: { input: unknown; answer: SecretAnswer<boolean> | SecretRefusal };
  verifyEquals: { input: unknown; answer: SecretAnswer<boolean> | SecretRefusal };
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
  waitingApprovals(): Promise<WaitingApprovals>;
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

export type ArrivedEmail = {
  key: string;
  from: string;
  to: string;
  size: number;
  messageId: string | null;
  data: ReadableStream<Uint8Array>;
};
