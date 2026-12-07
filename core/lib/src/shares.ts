import { z } from "zod";
import { resolveContextPath } from "./lib.ts";
import type { Person } from "./principal.ts";
import type { StreamEvent } from "./stream/processor.ts";

export const SHARE_CREATED = "events.iterate.com/share/created";
export const SHARE_ENDED = "events.iterate.com/share/ended";
export const SHARE_JOINED = "events.iterate.com/share/joined";

const LinkTo = z.strictObject({
  link: z.enum(["once", "many"]),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ShareCreated = z.strictObject({
  to: z.union([z.literal("anyone"), z.string().regex(/^[^@\s]+@[^@\s]+$/), LinkTo]),
  thing: z.strictObject({
    repo: z.string().regex(/^\/repos\/./),
    export: z.string().min(1),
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
  signed: boolean;
  joined: string[];
  ended: boolean;
};

const Joined = z.object({ person: z.object({ actor: z.string() }) });

export function mintsAShare(source: StreamEvent["source"]): boolean {
  if (source.signer) return source.signer.member === true;
  if (source.grant?.startsWith("key:")) return false;
  const { onBehalfOf } = source;
  if (!onBehalfOf) return true;
  const { grant } = onBehalfOf;
  return !!grant && !/^(share|key|person):/.test(grant);
}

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

export function shareProblem(path: string, created?: ShareCreated): string | undefined {
  const segments = path.split("/").slice(1);
  if (segments[0] !== "shares" || segments.length < 2 || segments.some((segment) => !segment))
    return `${path} is no share: a share is at /shares<path>/<id>`;
  if (segments[1] === "users" && segments.length <= 4)
    return `${path}: /users and /users/<id> are shared by no one`;
  const asked = (created?.args as { path?: unknown } | undefined)?.path;
  const shared = typeof asked === "string" ? resolveContextPath("/", asked) : undefined;
  if (shared && /^\/users(\/[^/]+)?$/.test(shared))
    return `${path}: /users and /users/<id> are shared by no one`;
  if (shared === "/")
    return `${path}: a share of / is the whole mind: share the mind, which a member signs`;
  return undefined;
}

