// shares.ts — A SHARE'S RULES, as the kernel takes them (core/itx/src/shares.ts opens a share by
// them), for any reader of a share's log: a members' list, a page. Pure: the log is read elsewhere.
//   events.iterate.com/share/created  {to, thing: {repo, export, file?}, args?, page, until}
//   events.iterate.com/share/ended    {reason?}
//   events.iterate.com/share/joined   {person}, the kernel's own fact
// A share is one context, `/shares<the shared path>/<id>`, and its log is the whole of it.
import { z } from "zod";
import { resolveContextPath } from "./lib.ts";
import type { Person } from "./principal.ts";
import type { StreamEvent } from "./stream/processor.ts";

export const SHARE_CREATED = "events.iterate.com/share/created";
export const SHARE_ENDED = "events.iterate.com/share/ended";
export const SHARE_JOINED = "events.iterate.com/share/joined";

const LinkTo = z.strictObject({
  link: z.enum(["once", "many"]),
  // the SHA-256 of the link's secret, in hex: the secret itself is in no log
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ShareCreated = z.strictObject({
  to: z.union([z.literal("anyone"), z.string().regex(/^[^@\s]+@[^@\s]+$/), LinkTo]),
  thing: z.strictObject({
    repo: z.string().regex(/^\/repos\/./),
    export: z.string().min(1),
    // the module that exports it, when it is not the repo's entry
    file: z.string().min(1).optional(),
  }),
  args: z.json().optional(),
  page: z.union([z.string().regex(/^\//), z.url({ protocol: /^https$/ })]),
  until: z.number().nullable(),
});
export type ShareCreated = z.infer<typeof ShareCreated>;

export type Share = {
  path: string;
  created: ShareCreated;
  // a member's key signed the share/created: what a thing with `static signedBy = "member"` needs
  signed: boolean;
  // who joined by the link, in order: of a link "once", the first is its holder
  joined: string[];
  ended: boolean;
};

const Joined = z.object({ person: z.object({ actor: z.string() }) });

/** WHO MAY MAKE OR END A SHARE: the mind's own code, a member's own session, a member's key, and
 *  code that a member's session asked for (a script, a facet's call). Never a share's session
 *  (grant `share:`), a person's view (a stamp with no grant), or a key's session (`key:`).
 *  `grant` on a stamp is only ever a member's session's, or one of those prefixes
 *  (on-behalf-of.ts `askerOf`; iterate-context-durable-object.ts `requesterOf`,
 *  `#causeNamingCaller`; person-context.ts stamps a person with no grant). */
export function mintsAShare(source: StreamEvent["source"]): boolean {
  if (source.signer) return source.signer.member === true;
  // a key's session's own append: stampCaller writes its grant beside its principal
  if (source.grant?.startsWith("key:")) return false;
  const { onBehalfOf } = source;
  if (!onBehalfOf) return true;
  const { grant } = onBehalfOf;
  return !!grant && !/^(share|key|person):/.test(grant);
}

/** THE SHARE AT `path`, FROM ITS LOG: its first share/created that counts, or none. */
export function shareOf(path: string, events: readonly StreamEvent[]): Share | undefined {
  let share: Share | undefined;
  for (const event of events) {
    if (!share) {
      if (event.type !== SHARE_CREATED || !mintsAShare(event.source)) continue;
      const created = ShareCreated.safeParse(event.payload);
      if (!created.success) continue;
      share = {
        path,
        created: created.data,
        signed: event.source.signer?.member === true,
        joined: [],
        ended: false,
      };
    } else if (event.type === SHARE_ENDED && mintsAShare(event.source)) share.ended = true;
    else if (event.type === SHARE_JOINED && event.source.platform) {
      const joined = Joined.safeParse(event.payload);
      if (joined.success && !share.joined.includes(joined.data.person.actor))
        share.joined.push(joined.data.person.actor);
    }
  }
  return share;
}

export function isLive(share: Share, now: number): boolean {
  return !share.ended && (share.created.until === null || share.created.until > now);
}

/** Whether `person` holds the live share. An address is held by whoever proved it: a passkey's
 *  or a mailed code's sign-in. */
export function holds(share: Share, person: Person, now: number): boolean {
  if (!isLive(share, now)) return false;
  const { to } = share.created;
  if (to === "anyone") return true;
  if (typeof to === "string")
    return (
      (person.method === "passkey" || person.method === "email") &&
      person.email.toLowerCase() === to.toLowerCase()
    );
  return to.link === "once"
    ? share.joined[0] === person.userId
    : share.joined.includes(person.userId);
}

/** WHY A SHARE AT `path` IS REFUSED, or undefined. The kernel's facts on `/users/<id>` are no
 *  person's to share: neither a share of `/users` or `/users/<id>` itself (its path), nor one
 *  whose args name it. Args that name `/` are the whole mind: that is the mind's own share, which
 *  a member signs (a thing with `signedBy = "member"`), never a share of a context. */
export function shareProblem(path: string, created?: ShareCreated): string | undefined {
  const segments = path.split("/").slice(1);
  if (segments[0] !== "shares" || segments.length < 2 || segments.some((segment) => !segment))
    return `${path} is no share: a share is at /shares<path>/<id>`;
  if (segments[1] === "users" && segments.length <= 4)
    return `${path}: /users and /users/<id> are shared by no one`;
  const asked = (created?.args as { path?: unknown } | undefined)?.path;
  // as a `cd` reads it: "", "//" and "/users//" are "/" and "/users"
  const shared = typeof asked === "string" ? resolveContextPath("/", asked) : undefined;
  if (shared && /^\/users(\/[^/]+)?$/.test(shared))
    return `${path}: /users and /users/<id> are shared by no one`;
  if (shared === "/")
    return `${path}: a share of / is the whole mind: share the mind, which a member signs`;
  return undefined;
}

