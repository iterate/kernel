import type { Person } from "./principal.ts";
import type { StreamEvent } from "./stream/processor.ts";
import { expect, test } from "vitest";
import { holds, mintsAShare, shareOf, shareProblem, SHARE_CREATED, SHARE_ENDED, SHARE_JOINED } from "./shares.ts";

const PATH = "/shares/rooms/a/s1";
const created = {
  to: "anyone",
  thing: { repo: "/repos/things", export: "Room" },
  page: "/rooms/a",
  until: null,
};
let offset = 0;
const event = (type: string, payload: Record<string, unknown>, source: object = {}): StreamEvent => ({
  type,
  payload,
  offset: ++offset,
  createdAt: new Date(0).toISOString(),
  path: PATH,
  source: { origin: "test", ...source },
});

const guest: Person = { userId: "usr_guest", email: "", name: "Ada", method: "guest" };
const andy: Person = { userId: "usr_andy", email: "Andy@Example.com", name: "Andy", method: "email" };
const bob: Person = { userId: "usr_bob", email: "", name: "Bob", method: "guest" };
const NOW = 1_000_000;

test("the stamps that make a share: the mind's code, a member, a member's key and a member's script; never a share's session, a person's view or a key", () => {
  const ada = { actor: "usr_guest", name: "Ada", kind: "guest" as const };
  // the mind's own code, and a member's own session (`source.principal`)
  expect(mintsAShare({ origin: "o" })).toBe(true);
  expect(mintsAShare({ origin: "o", principal: { actor: "usr_m" }, grant: "grt_1" })).toBe(true);
  expect(mintsAShare({ origin: "o", signer: { principal: { actor: "usr_m" }, key: "k", member: true } })).toBe(true);
  // a member's script, or code that a member's session called: the session's own grant
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: { actor: "usr_m" }, grant: "grt_1", run: "/a@3" } })).toBe(true);
  // a person's view, as person-context.ts stamps it: no grant, its own `call`
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: ada, via: { appPage: "meet.example" }, call: "/rooms/a#append" } })).toBe(false);
  // code that a person's view called, and a run that such code started: no grant either
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: ada, run: "/a@4" } })).toBe(false);
  // a share's session, and a facet that it called
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: ada, grant: "share:/shares/x/s" } })).toBe(false);
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: ada, grant: "share:/shares/x/s", call: "/x#room.say" } })).toBe(false);
  expect(mintsAShare({ origin: "o", onBehalfOf: { principal: ada, grant: "key:k1", call: "/x#room.say" } })).toBe(false);
  // a key's session's own append
  expect(mintsAShare({ origin: "o", principal: { actor: "svc" }, grant: "key:k1" })).toBe(false);
  // a signer who is no member, with no stamp beside
  expect(mintsAShare({ origin: "o", platform: true, signer: { principal: { actor: "usr_x" }, key: "k" } })).toBe(false);
  expect(mintsAShare({ origin: "o", signer: { principal: { actor: "usr_x" }, key: "k" }, onBehalfOf: { principal: ada } })).toBe(false);
});

test("the first share/created that counts is the share; one that does not count, or does not parse, is passed over", () => {
  const byGuest = event(SHARE_CREATED, { ...created, to: "x@y.z" }, { onBehalfOf: { principal: { actor: "usr_guest" }, call: "/a#append" } });
  const unparsed = event(SHARE_CREATED, { ...created, page: "javascript:alert(1)" });
  const extra = event(SHARE_CREATED, { ...created, more: 1 });
  const first = event(SHARE_CREATED, created);
  const second = event(SHARE_CREATED, { ...created, to: "x@y.z" });
  expect(shareOf(PATH, [])).toBeUndefined();
  expect(shareOf(PATH, [byGuest, unparsed, extra])).toBeUndefined();
  expect(shareOf(PATH, [byGuest, unparsed, extra, first, second])).toEqual({
    path: PATH,
    created,
    signed: false,
    joined: [],
    ended: false,
  });
  const signed = event(SHARE_CREATED, created, { signer: { principal: { actor: "usr_m" }, key: "k", member: true } });
  expect(shareOf(PATH, [signed])?.signed).toBe(true);
});

test("an end counts as a share/created would; a join is the platform's alone", () => {
  const ended = shareOf(PATH, [
    event(SHARE_CREATED, created),
    event(SHARE_ENDED, {}, { onBehalfOf: { principal: { actor: "usr_guest" }, grant: "share:/x" } }),
  ]);
  expect(ended?.ended).toBe(false);
  expect(shareOf(PATH, [event(SHARE_ENDED, {}), event(SHARE_CREATED, created)])?.ended).toBe(false);
  expect(shareOf(PATH, [event(SHARE_CREATED, created), event(SHARE_ENDED, {})])?.ended).toBe(true);
  const link = { ...created, to: { link: "many", hash: "a".repeat(64) } };
  const joined = shareOf(PATH, [
    event(SHARE_CREATED, link),
    event(SHARE_JOINED, { person: { actor: "usr_forged" } }),
    event(SHARE_JOINED, { person: { actor: "usr_bob" } }, { platform: true }),
  ]);
  expect(joined?.joined).toEqual(["usr_bob"]);
});

test("who holds a share: anyone, a proven address in any case, the first of a link once, each of a link many; none after its end or its until", () => {
  const share = (to: unknown, more: object = {}) => ({
    path: PATH,
    created: { ...created, to, ...more } as never,
    signed: false,
    joined: ["usr_guest", "usr_bob"],
    ended: false,
  });
  expect(holds(share("anyone"), guest, NOW)).toBe(true);
  expect(holds(share("andy@example.COM"), andy, NOW)).toBe(true);
  expect(holds(share("andy@example.com"), guest, NOW)).toBe(false);
  // a guest who typed an address proved none
  expect(holds(share("andy@example.com"), { ...guest, email: "andy@example.com" } as never, NOW)).toBe(false);
  const once = { link: "once", hash: "a".repeat(64) };
  const many = { link: "many", hash: "a".repeat(64) };
  expect(holds(share(once), guest, NOW)).toBe(true);
  expect(holds(share(once), bob, NOW)).toBe(false);
  expect(holds(share(many), bob, NOW)).toBe(true);
  expect(holds(share(many), andy, NOW)).toBe(false);
  expect(holds({ ...share("anyone"), ended: true }, guest, NOW)).toBe(false);
  expect(holds(share("anyone", { until: NOW }), guest, NOW)).toBe(false);
  expect(holds(share("anyone", { until: NOW + 1 }), guest, NOW)).toBe(true);
});

test("a share is at /shares<path>/<id>, and /users and /users/<id> themselves are shared by no one", () => {
  expect(shareProblem("/shares/rooms/a/s1")).toBeUndefined();
  expect(shareProblem("/shares/s1")).toBeUndefined();
  expect(shareProblem("/shares/users/usr_1/home/s1")).toBeUndefined();
  expect(shareProblem("/shares")).toMatch(/no share/);
  expect(shareProblem("/rooms/a/s1")).toMatch(/no share/);
  expect(shareProblem("/shares/users")).toMatch(/shared by no one/);
  expect(shareProblem("/shares/users/s1")).toMatch(/shared by no one/);
  expect(shareProblem("/shares/users/usr_1/s1")).toMatch(/shared by no one/);
  const args = (path: string) => ({ ...created, args: { path } }) as never;
  expect(shareProblem("/shares/s1", args("/users/usr_1"))).toMatch(/shared by no one/);
  expect(shareProblem("/shares/s1", args("/users"))).toMatch(/shared by no one/);
  expect(shareProblem("/shares/s1", args("/users/usr_1/home"))).toBeUndefined();
  expect(shareProblem("/shares/s1", args("/"))).toMatch(/share the mind/);
  for (const path of ["", "//", "/./", "users/.."])
    expect(shareProblem("/shares/s1", args(path))).toMatch(/share the mind/);
  for (const path of ["/users//", "users/usr_1/", "/users/usr_1/home/.."])
    expect(shareProblem("/shares/s1", args(path))).toMatch(/shared by no one/);
  expect(shareProblem("/shares/s1", { ...created } as never)).toBeUndefined();
});
