// Attribution, not authority: the code still calls as loaded code. Signed because anyone can
// write a cause, and a name is worth forging; `purpose` keeps it apart from the secret's other tokens.
import type { Principal } from "iterate/principal";
import type { StreamEvent } from "iterate/stream/processor";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import { z } from "zod";
import { signClaims, verifyClaims, type Caller } from "./caller.ts";

// `run` names a script's request (`<path>@<offset>`), `call` a person's own call into a facet
// (`<path>#<facet>.<method>`): one of the two on a call made for someone. A holder's stamp has
// neither: it names who holds a lent callback, not a call (person-context.ts). `via` is the
// caller's (caller.ts). `turn` is the person's own event that a run says it acts on
// (`<path>@<offset>`): the run's context checked it when the run began (`turnProblem`).
// `session` is the context of the person's coding session that asked for the run, as its client
// says: kept only when the person's own sign-in wrote that context (`isSessionOf`).
export type OnBehalfOf = {
  principal: Principal;
  grant?: string;
  via?: { appPage: string };
  run?: string;
  call?: string;
  turn?: string;
  session?: string;
  // A member of the mind asks. Only on a Caller, where kernel code sets it for a person's view,
  // and on what `askerOf` answers: a token and a stamp have no such field (`OnBehalfOfStamp`).
  member?: true;
};

const PrincipalStamp = z.object({
  actor: z.string(),
  email: z.string().optional(),
  // a person's name to show, and that they are a guest (iterate/principal `Principal.name`,
  // `kind`): neither decides anything
  name: z.string().optional(),
  kind: z.literal("guest").optional().catch(undefined),
  impersonatedBy: z.object({ actor: z.string(), email: z.string() }).optional(),
});

export const OnBehalfOfStamp = z.object({
  principal: PrincipalStamp,
  grant: z.string().optional(),
  via: z.object({ appPage: z.string() }).optional(),
  run: z.string().optional(),
  call: z.string().optional(),
  turn: z.string().optional(),
  session: z.string().optional(),
});

const Claims = z.object({
  purpose: z.literal("on-behalf-of"),
  onBehalfOf: OnBehalfOfStamp,
  expiresAt: z.number(),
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
  const claims = Claims.safeParse(await verifyClaims(token, secret));
  if (!claims.success || claims.data.expiresAt < now) return undefined;
  return claims.data.onBehalfOf;
}

/** WHO ASKED FOR A CALL, AS THE KERNEL ITSELF KNOWS THEM: a member's own session, or a person's
 *  one-context view (person-context.ts names the person on the Caller of a person method's call).
 *  Read from the Caller, which only the kernel's own code sets (caller.ts), and never from the
 *  cause: loaded code hands its cause back, and the token on it could be one that it kept from
 *  another call. So a call that came through loaded code (a script, a worker, a facet) names
 *  nobody here, whatever its cause says. `call` is `<path>#<facet>.<method>`.
 *
 *  `member` says that a member of the mind asks: in their own session, or through a person's
 *  view, where the view says so from the boundary's stamp. A key's session names the service that
 *  the key speaks for, which is no member (core/mind-worker rpc.ts). A guest and a person who
 *  proved an address and is no member have no mark, and no other field tells the two from a
 *  member. */
export function askerOf(caller: Caller, call: string): OnBehalfOf | undefined {
  const { principal, grant, via, onBehalfOf } = caller;
  if (principal)
    return { principal, grant, via, call, ...(!grant?.startsWith("key:") && { member: true }) };
  if (!onBehalfOf) return undefined;
  const { principal: person, grant: held, via: page, member } = onBehalfOf;
  // a share's session names its share (`ItxEntrypoint` props); a person's view has no grant here
  const share = held?.startsWith("share:") ? { grant: held } : {};
  return { principal: person, ...share, via: page, call, member };
}

/** WHO ASKED FOR A METHOD CALL OF A LOADED WORKER (`workers.get(spec).<method>()`, so `itx.<app>`
 *  too), which the worker's `onBehalfOf()` answers (iterate/sdk). Two sources, and the answer
 *  says which:
 *  - THE KERNEL'S OWN RECORD (`askerOf`): a member's own session or page made this very call, or
 *    a person's view did. It has `call`, `<path>#workers.<method>`, and `member: true` for a
 *    member. Nothing else has that mark.
 *  - THE CALL'S CAUSE, when code made the call (a script, a facet, another worker): the person
 *    whom the platform's signed token on the cause names, as an event that this code appends is
 *    stamped (`source.onBehalfOf`). It has the token's own `run` or `call` (the script's request,
 *    the facet's call), and NEVER `member`: the token is the platform's word that this person
 *    asked for that run or call, and code that got it in a cause can hand it on while it lasts.
 *    So it says for whom the code says it works, and is no proof that the person asked for this.
 *  Nobody: code whose cause names nobody (an agent's turn that a delivery began, a schedule), a
 *  forged or ended token, and the target of a stored row (`Caller.runsRow`: a delivery, the
 *  ingress row), whose call the row chose, not the person. */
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

/** WHY AN EVENT IS NOT A TURN OF `person`, or undefined when it is one: the event a run names as
 *  the turn it acts on (`itx.run(script, { turn })`) holds words that the person gave. Either
 *  their page wrote it for them (`onBehalfOf` with no run), or their own sign-in wrote it and
 *  says in the payload that they typed it (`memberTurn: true`): a bridge on their computer
 *  writes every record of a session with that sign-in, a notice from an agent among them, and
 *  only it knows which the person typed. An event that a script wrote for them is the script's
 *  words, and a run's request is its script: a session could write either and then name it. */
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

/** How many of a session's first events `isSessionOf` reads: a bridge reports a session within its
 *  first few (8d2cd1eb's at offset 5, a beelink worker's at 13, on 5 Dec 2026). */
export const SESSION_HEAD_EVENTS = 64;

/** Whether the context whose first events these are is a session of `person`: their own sign-in
 *  wrote one of them, as the bridge on their computer writes each record of a session. */
export function isSessionOf(
  head: readonly Pick<StreamEvent, "source">[],
  person: Principal,
): boolean {
  return head.some((event) => event.source.principal?.actor === person.actor);
}
