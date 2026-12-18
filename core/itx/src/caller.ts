import {
  itxExpressionStepName,
  normalizedItxExpression,
  type ItxExpression,
  type ItxExpressionInput,
  type ItxExpressionPrefix,
} from "iterate/expression";
import { codedError } from "iterate/lib";
import { sha256Hex } from "iterate/acts";
import type { MemberPrincipal, MindPrincipal, Person, Principal } from "iterate/principal";
import type { Proof } from "iterate/proof";
import { base64url, fromBase64url } from "iterate/signed";
import type { EventCopiedFrom, StreamEventInput } from "iterate/stream/processor";
import { storedCause, type Cause } from "./cause.ts";
import type { OnBehalfOf } from "./on-behalf-of.ts";

export type Caller = {
  gadgetLend?: { path: string; registration: string };
  principal: MemberPrincipal | null;
  proofs?: readonly Proof[];
  grant?: string;
  /** Scoped key enrollment, never used to act as the member. */
  approvedBy?: string;
  person?: Person;
  mind?: MindPrincipal;
  via?: { appPage: string };
  memberEndsAt?: number;
  memberRequest?: true;
  path?: string;
  app?: true;
  config?: true;
  loadedByConfig?: true;
  platform?: true;
  ifTable?: { at: string; version: string };
  signer?: { principal: Principal; key: string; member?: boolean };
  delivery?: string;
  runsRow?: true;
  mcpServer?: true;
  // Set only by serve-host.ts when invoking the ingress row's target: lets loaded code receive the
  // signed visitor token (`x-iterate-visitor`) and `getMemberItx()`. Crosses no hop.
  ingressHandoff?: true;
  libraryHop?: true;
  processor?: { name: string; path: string };
  copiedFrom?: EventCopiedFrom;
  cause?: Cause;
  onBehalfOf?: OnBehalfOf;
};

export type MemberOfRequest = {
  principal: MemberPrincipal;
  grant?: string;
  person?: Person;
  appPage?: string;
  endsAt: number;
};
export const byPublishedConfig = (caller: Pick<Caller, "config" | "runsRow">): boolean =>
  caller.config === true && !caller.runsRow;

export const actsAsConfig = (
  caller: Pick<Caller, "config" | "loadedByConfig" | "runsRow">,
): boolean => byPublishedConfig(caller) || (caller.loadedByConfig === true && !caller.runsRow);

export function callSpanAttributes(call: ItxExpression, caller: Caller): Record<string, string> {
  return {
    "iterate.call": call.map(itxExpressionStepName).join(".").slice(0, 200),
    "iterate.caller": callerKind(caller),
    ...(caller.path && { "iterate.caller_path": caller.path }),
  };
}

function callerKind(caller: Caller): string {
  if (caller.app) return caller.config ? "config" : "loaded";
  if (caller.principal)
    return caller.via ? "page" : caller.grant?.startsWith("key:") ? "key" : "member";
  if (caller.onBehalfOf) return "person";
  if (caller.mind) return "mind";
  if (caller.mcpServer) return "mcp";
  if (caller.runsRow) return "row";
  if (caller.platform) return "platform";
  return caller.path ? "context" : "other";
}

export const ITX_GRANT_HEADER = "x-itx-grant";
export const ITX_APP_HEADER = "x-itx-app";
export const ITX_CALLER_PATH_HEADER = "x-itx-caller-path";
export const ITX_RUNS_ROW_HEADER = "x-itx-runs-row";
export const MEMBER_RUN_PATH_PREFIX = "/mcp/runs/";

const COMMIT_OID = /^[0-9a-f]{40}$/;

// A repo of the mind at pinned commits, read at `/`, where only published config writes `itx.repos`
// and only the platform writes `itx.config`: `itx.cd("/").repos.get(path).files({ commitOid })` or
// `itx.cd("/").config.appTree({ app, commits })`, with a cacheKey.
function isPinnedRepoSpec(spec: unknown): boolean {
  const { source, cacheKey } = (spec ?? {}) as { source?: unknown; cacheKey?: unknown };
  if (typeof cacheKey !== "string" || !Array.isArray(source) || source[0] !== "itx") return false;
  const cd = source[1] as unknown;
  if (!Array.isArray(cd) || cd[0] !== "cd" || cd[1] !== "/" || cd.length !== 2) return false;
  const [root, get, files, ...rest] = source.slice(2) as unknown[];
  if (rest.length > 0 || !Array.isArray(get)) return false;
  if (root === "repos")
    return (
      get[0] === "get" &&
      typeof get[1] === "string" &&
      Array.isArray(files) &&
      files[0] === "files" &&
      COMMIT_OID.test(String((files[1] as { commitOid?: unknown } | undefined)?.commitOid))
    );
  const commits = (get[1] as { commits?: unknown } | undefined)?.commits;
  return (
    root === "config" &&
    files === undefined &&
    get[0] === "appTree" &&
    !!commits &&
    typeof commits === "object" &&
    Object.keys(commits).length > 0 &&
    Object.values(commits).every((oid) => COMMIT_OID.test(String(oid)))
  );
}

// Whether a rule row names a Worker (`workers.get(spec)`) that is no pinned repo: code that config
// loads writes config's rows, but it cannot make a source that its caller chose into config.
function namesUnpinnedWorker(event: { type?: unknown }): boolean {
  if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") return false;
  const target = (event as { payload?: { target?: unknown } }).payload?.target;
  if (target === null || target === undefined) return false;
  let steps: ItxExpression;
  try {
    steps = normalizedItxExpression(target as ItxExpressionInput, { holes: true });
  } catch {
    return true;
  }
  return steps.some(
    (step, i) =>
      steps[i - 1] === "workers" && Array.isArray(step) && step[0] === "get" && !isPinnedRepoSpec(step[1]),
  );
}

export function stampCaller<E extends { type?: unknown; source?: StreamEventInput["source"] }>(
  event: E,
  caller: Caller,
  here: string,
): E & { source: NonNullable<StreamEventInput["source"]> } {
  const source: NonNullable<StreamEventInput["source"]> = { origin: caller.path || here };
  if (caller.cause) source.cause = storedCause(caller.cause);
  const label = event.source?.processor;
  if (label && caller.processor?.path === here)
    source.processor = {
      slug: caller.processor.name,
      version: String(label.version),
      ...(label.whileProcessing && {
        whileProcessing: {
          offset: Number(label.whileProcessing.offset),
          type: String(label.whileProcessing.type),
        },
      }),
    };
  if (caller.principal) source.principal = caller.principal;
  if (caller.principal && caller.grant) source.grant = caller.grant;
  if (caller.principal && caller.via) source.via = caller.via;
  if (caller.onBehalfOf) source.onBehalfOf = caller.onBehalfOf;
  if (caller.platform && caller.signer) source.signer = caller.signer;
  else if (caller.platform) source.platform = true;
  if (byPublishedConfig(caller) || (actsAsConfig(caller) && !namesUnpinnedWorker(event)))
    source.config = true;
  if (caller.copiedFrom) source.copiedFrom = caller.copiedFrom;
  const stamped = { ...event, source };
  if (!source.signer) delete (stamped as { signed?: unknown }).signed;
  return stamped;
}

export function refusePlatformIdempotencyKeys(
  events: readonly StreamEventInput[],
  caller: Caller,
): void {
  if (caller.platform && !caller.signer) return;
  const fromOutside = caller.app || caller.principal || caller.mind || caller.signer;
  for (const event of events) {
    if (event.type === "events.iterate.com/itx/schedule-set")
      refusePlatformIdempotencyKeys(
        (event.payload as { events?: StreamEventInput[] }).events || [],
        caller,
      );
    const key = event.idempotencyKey;
    if (!key) continue;
    if (
      /^mind\/identity-record(?:-refused)?:/.test(key) ||
      (fromOutside && /^(?:itx|mind|repo|workspace|sandbox|secret)[/@]/.test(key))
    )
      throw codedError("FORBIDDEN", `idempotency key ${JSON.stringify(key)} is the platform's`);
  }
}

const PLATFORM_FACT_TYPES: ReadonlySet<string> = new Set([
  "events.iterate.com/mind/worker-updated",
  "events.iterate.com/mind/worker-update-failed",
  "events.iterate.com/mind/stack-deployed",
  "events.iterate.com/mind/identity-record-accepted",
  "events.iterate.com/mind/identity-record-refused",
  "events.iterate.com/email/arrived",
  "events.iterate.com/email/sent",
  "events.iterate.com/email/forward-failed",
  "events.iterate.com/email/forwarded",
  "events.iterate.com/email/forward-requests-closed",
  "events.iterate.com/email/send-failed",
  "events.iterate.com/email/delivery-failed",
  "events.iterate.com/webhook/received",
  "events.iterate.com/repo/pushed",
  "events.iterate.com/repo/cloned",
  "events.iterate.com/repo/fetched",
  "events.iterate.com/repo/token-created",
  "events.iterate.com/repo/token-revoked",
  "events.iterate.com/approval/act-held",
  "events.iterate.com/approval/act-approved",
  "events.iterate.com/approval/act-rejected",
  "events.iterate.com/approval/hold-expired",
  "events.iterate.com/approval/act-done",
  "events.iterate.com/approval/rule-set",
  "events.iterate.com/approval/rule-proposed",
  "events.iterate.com/approval/rule-proposal-signed",
  "events.iterate.com/approval/rule-proposal-rejected",
  "events.iterate.com/approval/locked",
  "events.iterate.com/approval/unlocked",
  "events.iterate.com/itx/signed-request-sent",
  "events.iterate.com/itx/link-measured",
  "events.iterate.com/itx/rpc-stub-attached",
  "events.iterate.com/itx/rpc-stub-detached",
  "events.iterate.com/devices/lend-connected",
  "events.iterate.com/devices/lend-ended",
  "events.iterate.com/gadgets/lend-connected",
  "events.iterate.com/gadgets/lend-ended",
]);

export const isConfigPointerMatch = (match: ItxExpressionPrefix) =>
  itxExpressionStepName(match[1]) === "config";

export const isReposRootMatch = (match: ItxExpressionPrefix) =>
  itxExpressionStepName(match[1]) === "repos";

export function refuseNonPlatformWrites(
  events: readonly StreamEventInput[],
  caller: Caller,
  atPath = "/",
): void {
  if (!caller.platform || caller.signer) refuseThePlatformsOwn(events, caller, atPath);
  refusePlatformIdempotencyKeys(events, caller);
}

function refuseThePlatformsOwn(
  events: readonly StreamEventInput[],
  caller: Caller,
  atPath: string,
): void {
  for (const event of events) {
    if (event.type === "events.iterate.com/itx/schedule-set")
      refuseThePlatformsOwn(
        (event.payload as { events: StreamEventInput[] }).events,
        caller,
        atPath,
      );
    if (PLATFORM_FACT_TYPES.has(event.type))
      throw codedError(
        "FORBIDDEN",
        `${event.type} is the platform's own fact: no one else appends or schedules it`,
      );
    if (event.type === "events.iterate.com/itx/rewrite-rule-configured") {
      const match = (event.payload as { match: ItxExpressionPrefix }).match;
      if (isConfigPointerMatch(match))
        throw codedError(
          "FORBIDDEN",
          "`itx.config` is the mind's published config: only the platform's publication writes it (commit to /repos/config)",
        );
      if (atPath === "/" && isReposRootMatch(match) && !byPublishedConfig(caller))
        throw codedError(
          "FORBIDDEN",
          "`itx.repos` at `/` is owned by published config: only the platform or published config writes it",
        );
    }
  }
}

export { sha256Hex };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const hmacKeys = new Map<string, CryptoKey>();
async function hmacKey(secret: string, usage: "sign" | "verify") {
  const name = `${usage}:${secret}`;
  const kept = hmacKeys.get(name);
  if (kept) return kept;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
  if (hmacKeys.size >= 16) hmacKeys.clear();
  hmacKeys.set(name, key);
  return key;
}

export async function signClaims(claims: unknown, secret: string): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret, "sign"),
    encoder.encode(payload),
  );
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

export async function verifyClaims(token: string, secret: string): Promise<unknown> {
  if (!secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  let signature: Uint8Array<ArrayBuffer>;
  let claims: unknown;
  try {
    signature = fromBase64url(token.slice(dot + 1));
    claims = JSON.parse(decoder.decode(fromBase64url(payload)));
  } catch {
    return null;
  }
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    signature,
    encoder.encode(payload),
  );
  return valid ? claims : null;
}
