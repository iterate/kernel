import type { Principal } from "iterate/principal";
import type { StreamEvent } from "iterate/stream/processor";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import * as v from "valibot";
import { signClaims, verifyClaims, type Caller } from "./caller.ts";

export type OnBehalfOf = {
  principal: Principal;
  grant?: string;
  via?: { appPage: string };
  run?: string;
  call?: string;
  turn?: string;
  session?: string;
  member?: true;
  registration?: string;
};

const PrincipalStamp = v.object({
  actor: v.string(),
  email: v.optional(v.string()),
  name: v.optional(v.string()),
  kind: v.fallback(v.optional(v.picklist(["mind", "guest"])), undefined),
  hostname: v.optional(v.string()),
  impersonatedBy: v.optional(v.object({ actor: v.string(), email: v.string() })),
});

export const OnBehalfOfStamp = v.object({
  principal: PrincipalStamp,
  grant: v.optional(v.string()),
  via: v.optional(v.object({ appPage: v.string() })),
  run: v.optional(v.string()),
  call: v.optional(v.string()),
  turn: v.optional(v.string()),
  session: v.optional(v.string()),
});

const Claims = v.object({
  purpose: v.literal("on-behalf-of"),
  onBehalfOf: OnBehalfOfStamp,
  expiresAt: v.number(),
});

export function mintOnBehalfOf(
  onBehalfOf: OnBehalfOf,
  secret: string,
  now: number,
): Promise<string> {
  const expiresAt = now + RUN_DEADLINE_MS + 60_000;
  return signClaims({ purpose: "on-behalf-of", onBehalfOf, expiresAt }, secret);
}

export async function verifyOnBehalfOf(
  token: string | undefined,
  secret: string,
  now: number,
): Promise<OnBehalfOf | undefined> {
  if (!token) return undefined;
  const claims = v.safeParse(Claims, await verifyClaims(token, secret));
  if (!claims.success || claims.output.expiresAt < now) return undefined;
  return claims.output.onBehalfOf;
}

export function askerOf(caller: Caller, call: string, facetPath?: string): OnBehalfOf | undefined {
  const { principal, grant, via, onBehalfOf } = caller;
  if (principal) {
    const lend = caller.gadgetLend;
    return {
      principal, grant, via, call,
      ...(!grant?.startsWith("key:") && { member: true }),
      ...(lend && lend.path === facetPath && { registration: lend.registration }),
    };
  }
  if (!onBehalfOf) return undefined;
  const { principal: person, via: page, member } = onBehalfOf;
  return { principal: person, via: page, call, member };
}

export async function askerOfWorkerCall(
  caller: Caller,
  call: string,
  signingSecret: (() => Promise<string>) | undefined,
  now: number,
): Promise<OnBehalfOf | undefined> {
  if (caller.runsRow) return undefined;
  const known = askerOf(caller, call);
  if (known) return known;
  const token = caller.cause?.onBehalfOf;
  if (!token || !signingSecret) return undefined;
  return verifyOnBehalfOf(token, await signingSecret(), now);
}

export function turnProblem(
  event: Pick<StreamEvent, "type" | "source" | "payload"> | undefined,
  person: Principal,
): string | undefined {
  if (!event) return "there is no such event";
  if (event.type === "events.iterate.com/itx/run-requested")
    return "it is a run's request, whose words are its script's";
  const { principal, onBehalfOf } = event.source;
  if (principal) {
    if (principal.actor !== person.actor) return "another person wrote it";
    return (event.payload as { memberTurn?: unknown } | undefined)?.memberTurn === true
      ? undefined
      : "its writer does not say that the person typed it (payload.memberTurn)";
  }
  if (!onBehalfOf) return "no person wrote it";
  if (onBehalfOf.run) return "a script wrote it";
  return onBehalfOf.principal.actor === person.actor ? undefined : "another person wrote it";
}

export const SESSION_HEAD_EVENTS = 64;

export function isSessionOf(
  head: readonly Pick<StreamEvent, "source">[],
  person: Principal,
): boolean {
  return head.some((event) => event.source.principal?.actor === person.actor);
}
