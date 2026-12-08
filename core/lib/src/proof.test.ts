import { inspect } from "node:util";
import { expect, test } from "vitest";
import { proofsFromCaller, redactCredential } from "./proof.ts";

test("redactCredential hides raw secrets in string, JSON, and inspect output", () => {
  const secret = "itan_super_secret_token_value";
  const cred = redactCredential({ scheme: "bearer", token: secret });
  expect(String(cred)).toBe("REDACTED");
  expect(JSON.stringify({ cred })).toBe('{"cred":"REDACTED"}');
  expect(inspect(cred)).toBe("REDACTED");
  expect(cred.exposeSecret()).toEqual({ scheme: "bearer", token: secret });
});

test("proofsFromCaller builds canonical browser, user, mind, and ticket proofs", () => {
  expect(
    proofsFromCaller({
      person: { userId: "anon:browser-1", email: "", name: "Visitor", method: "anonymous" },
      member: false,
      via: "shop.example.com",
      endsAt: 1000,
    }),
  ).toEqual([
    { kind: "browser", id: "browser-1", audience: "https://shop.example.com", endsAt: 1000 },
  ]);

  expect(
    proofsFromCaller({
      person: { userId: "u_ada", email: "ada@example.com", name: "Ada", method: "passkey" },
      member: true,
      via: "shop.example.com",
      browserId: "browser-2",
      ticket: { id: "tkt_1", path: "/apps/shop", createdBy: "u_owner", label: "VIP" },
      endsAt: 2000,
    }),
  ).toEqual([
    { kind: "browser", id: "browser-2", audience: "https://shop.example.com", endsAt: 2000 },
    {
      kind: "user",
      id: "u_ada",
      method: "passkey",
      email: "ada@example.com",
      name: "Ada",
      member: true,
      audience: "https://shop.example.com",
      endsAt: 2000,
    },
    {
      kind: "ticket",
      id: "tkt_1",
      path: "/apps/shop",
      createdBy: "u_owner",
      label: "VIP",
      audience: "https://shop.example.com",
      endsAt: 2000,
    },
  ]);

  expect(
    proofsFromCaller({
      person: {
        userId: "mind_peer",
        email: "",
        name: "iterate.peer.example",
        method: "mind",
        mind: { id: "mind_peer", hostname: "iterate.peer.example", userId: "mind_peer" },
      },
      member: false,
      via: null,
    }),
  ).toEqual([
    {
      kind: "mind",
      id: "mind_peer",
      hostname: "iterate.peer.example",
      userId: "mind_peer",
      audience: "*",
    },
  ]);

  expect(proofsFromCaller({ person: null, member: false, via: null })).toEqual([]);
});
