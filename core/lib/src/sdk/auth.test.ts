import { expect, test } from "vitest";
import { auth } from "./auth.ts";

test("require enforces same-origin CSRF on POST and WebSocket upgrades, and challenges signed-out requests", () => {
  expect(auth.require(workerRequest("POST", { origin: "https://evil.example" }))?.status).toBe(403);
  expect(auth.require(workerRequest("POST", { origin: "" }))?.status).toBe(403);
  expect(auth.require(workerRequest("POST", { origin: "https://worker.example", ...signedIn }))).toBeNull();
  expect(auth.require(workerRequest("GET", { origin: "https://evil.example", ...signedIn }))).toBeNull();
  const signedOut = auth.require(workerRequest("GET", {}));
  expect(signedOut?.status).toBe(401);
  expect(signedOut?.headers.get("WWW-Authenticate")).toBe('Bearer realm="iterate"');
  expect(auth.require(workerRequest("GET", { upgrade: "WebSocket", origin: "https://evil.example", ...signedIn }))?.status).toBe(403);
  expect(auth.require(workerRequest("GET", { upgrade: "WebSocket", origin: "https://worker.example", ...signedIn }))).toBeNull();
  expect(auth.require(workerRequest("GET", { upgrade: "WebSocket", ...signedIn }))).toBeNull();
});

const signedIn = { "x-itx-principal": JSON.stringify({ actor: "user:1" }) };
const person = {
  "x-itx-person": JSON.stringify({
    userId: "user_1",
    email: "a@example.com",
    name: "a",
    method: "email",
  }),
};
test.for<{ name: string; headers: Record<string, string>; method?: string; status: number | null }>(
  [
    { name: "a person", headers: person, status: null },
    { name: "a member, stamped both", headers: { ...person, ...signedIn }, status: null },
    { name: "signed out", headers: {}, status: 401 },
    {
      name: "a person's cross-site POST",
      headers: { origin: "https://evil.example", ...person },
      method: "POST",
      status: 403,
    },
    {
      name: "a person's same-origin POST",
      headers: { origin: "https://worker.example", ...person },
      method: "POST",
      status: null,
    },
  ],
)("requirePerson: $name → $status", ({ headers, method, status }) => {
  const response = auth.requirePerson(workerRequest(method || "GET", headers));
  expect(response?.status ?? null).toBe(status);
  if (status === 401)
    expect(response!.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="iterate", scope="identity"',
    );
});

test("a guest passes no guard that did not ask for guests, and a guest with email throws", () => {
  const stamp = { userId: "user_1", email: "", name: "Bob", method: "guest" };
  const request = workerRequest("GET", { "x-itx-person": JSON.stringify(stamp) });
  expect(auth.person(request)).toBeNull();
  expect(auth.requirePerson(request)).toMatchObject({ status: 403 });
  expect(auth.require(request)).toMatchObject({ status: 401 });
  expect(auth.person(request, { guests: true })).toEqual(stamp);
  expect(auth.requirePerson(request, { guests: true })).toBeNull();
  const bad = { userId: "user_1", email: "a@example.org", name: "Bob", method: "guest" };
  expect(() =>
    auth.person(workerRequest("GET", { "x-itx-person": JSON.stringify(bad) }), { guests: true }),
  ).toThrow();
});

// A member of another mind, which vouched for them: no address, no member here. EVERY GUARD
// REFUSES THEM unless its call says `{ minds: true }`; a guest's option does not take them, nor
// theirs a guest.
test("a member of another mind passes no guard that did not ask for minds", () => {
  const stamp = {
    userId: "user_1",
    email: "",
    name: "iterate.other.example",
    method: "mind",
    mind: { id: "b".repeat(64), hostname: "iterate.other.example", userId: "user_b" },
  };
  const request = workerRequest("GET", { "x-itx-person": JSON.stringify(stamp) });
  expect(auth.person(request)).toBeNull();
  expect(auth.person(request, { guests: true })).toBeNull();
  expect(auth.requirePerson(request)).toMatchObject({ status: 403 });
  expect(auth.requirePerson(request, { guests: true })).toMatchObject({ status: 403 });
  expect(auth.require(request)).toMatchObject({ status: 401 });
  expect(auth.principal(request)).toBeNull();
  expect(auth.person(request, { minds: true })).toEqual(stamp);
  expect(auth.requirePerson(request, { minds: true })).toBeNull();
  const guest = { userId: "user_2", email: "", name: "Bob", method: "guest" };
  const asGuest = workerRequest("GET", { "x-itx-person": JSON.stringify(guest) });
  expect(auth.person(asGuest, { minds: true })).toBeNull();
  // a stamp of the way mind with an address, or with no mind, is a defect
  for (const wrong of [
    { ...stamp, email: "a@example.org" },
    { ...stamp, mind: undefined },
  ])
    expect(() =>
      auth.person(workerRequest("GET", { "x-itx-person": JSON.stringify(wrong) }), { minds: true }),
    ).toThrow();
});

const MIND = { actor: "ab".repeat(32), kind: "mind", hostname: "iterate.peer.example" };
const byMind = { "x-itx-mind": JSON.stringify(MIND) };

test("a mind stamp gets 401 from auth.require and is read by auth.principal", () => {
  expect(auth.require(workerRequest("GET", byMind))?.status).toBe(401);
  expect(auth.require(workerRequest("POST", byMind))?.status).toBe(401);
  expect([
    auth.principal(workerRequest("GET", signedIn)),
    auth.principal(workerRequest("GET", byMind)),
    auth.principal(workerRequest("GET", {})),
  ]).toEqual([{ actor: "user:1" }, MIND, null]);
});

function workerRequest(method: string, headers: Record<string, string>) {
  return new Request("https://worker.example/x", { method, headers });
}

test("auth.facetSocket requires a person by default, refuses cross-site browsers even with public:true, and hands off server-to-server upgrades", () => {
  const unauth = auth.facetSocket(
    workerRequest("GET", { upgrade: "websocket", "x-iterate-serve-token": "tok-1" }),
    { path: "/calls/demo", facet: "call" },
  );
  expect(unauth.status).toBe(401);

  const crossSitePublic = auth.facetSocket(
    workerRequest("GET", {
      upgrade: "websocket",
      origin: "https://evil.example",
      "x-iterate-serve-token": "tok-1",
    }),
    { path: "/calls/demo", facet: "call", public: true },
  );
  expect(crossSitePublic.status).toBe(403);

  const serverToServer = auth.facetSocket(
    workerRequest("GET", {
      upgrade: "websocket",
      "x-iterate-serve-token": "tok-1",
    }),
    { path: "/calls/demo", facet: "call", meta: { leg: "phone:abc" }, public: true },
  );
  expect(serverToServer.status).toBe(426);
  expect(serverToServer.headers.get("x-iterate-serve")).toBe("facet-socket");
  expect(serverToServer.headers.get("x-iterate-serve-token")).toBe("tok-1");
  expect(serverToServer.headers.get("x-iterate-serve-facet")).toBe("call");
});
