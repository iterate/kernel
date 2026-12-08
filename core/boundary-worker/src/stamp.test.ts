// WHAT THE BOUNDARY STAMPS on a mind hostname's request (./stamp.ts): the person, from the auth
// Worker's answer for the session cookie or for a bearer (the app's own MCP client's).
import { stampedPersonOf } from "iterate/principal";
import type { AuthService, TokenIdentity } from "iterate/workers";
import { expect, test } from "vitest";
import { stampedRequest } from "./stamp.ts";

const config = { controlPlaneHostname: "iterate.example.com" };
const signedIn: TokenIdentity = {
  principal: { actor: "user_1", email: "ada@elsewhere.example" },
  grant: "grant_1",
  expiresAt: 2_000_000_000,
  member: false,
  method: "email",
};

test("by a bearer, the person is stamped with how they signed in, and a stamp the caller sent is dropped", async () => {
  const request = new Request("https://app.example.com/", {
    headers: {
      authorization: "Bearer t",
      "x-itx-person": JSON.stringify({ userId: "user_2", method: "passkey" }),
    },
  });
  const auth = { whoIs: async () => signedIn } as unknown as AuthService;
  const stamped = await stampedRequest(request, { auth, route: null, config });
  expect(JSON.parse(stamped.forwarded.headers.get("x-itx-person")!)).toEqual({
    userId: "user_1",
    email: "ada@elsewhere.example",
    name: "ada",
    method: "email",
  });
  // the app reads it through the SDK
  expect(stampedPersonOf(stamped.forwarded)).toMatchObject({ method: "email" });
  expect(stamped).toMatchObject({ caller: "non-member" });
  // a person who is no member gets when the sign-in ends, and no principal
  expect(stamped.forwarded.headers.get("x-itx-expires")).toBe("2000000000");
  expect(stamped.forwarded.headers.get("x-itx-principal")).toBeNull();
});

test("legacy __Host-iterate-session cookies on a mind host are stripped and stamp nobody", async () => {
  const asked: string[] = [];
  const auth = {
    whoIs: async (token: string) => {
      asked.push(token);
      return { ...signedIn, member: true, method: "passkey" as const };
    },
  } as unknown as AuthService;
  const stamped = await stampedRequest(
    new Request("https://app.example.com/", {
      headers: { cookie: "__Host-iterate-session=stale; app=kept" },
    }),
    { auth, route: null, config },
  );
  expect(asked).toEqual([]);
  expect(stamped).toMatchObject({ caller: "anonymous", email: null });
  expect(stamped.forwarded.headers.get("x-itx-principal")).toBeNull();
  expect(stamped.forwarded.headers.get("x-itx-person")).toBeNull();
  expect(stamped.forwarded.headers.get("cookie")).toBe("app=kept");
});

test("a member's passkey bearer is stamped on the person, beside the principal", async () => {
  const member: TokenIdentity = { ...signedIn, member: true, method: "passkey" };
  const auth = { whoIs: async () => member } as unknown as AuthService;
  const stamped = await stampedRequest(
    new Request("https://app.example.com/", { headers: { authorization: "Bearer t" } }),
    { auth, route: null, config },
  );
  expect(stampedPersonOf(stamped.forwarded)).toEqual({
    userId: "user_1",
    email: "ada@elsewhere.example",
    name: "ada",
    method: "passkey",
  });
  expect(stamped).toMatchObject({ caller: "member" });
  expect(stamped.forwarded.headers.get("x-itx-principal")).not.toBeNull();
});

test("a token as the password of Basic, as git sends one, is read as a bearer is, and never reaches the app", async () => {
  const member: TokenIdentity = { ...signedIn, member: true, method: "passkey" };
  const asked: unknown[] = [];
  const auth = {
    whoIs: async (token: string, resource: string) => {
      asked.push([token, resource]);
      return token === "t.o:k" ? member : null;
    },
  } as unknown as AuthService;
  const basic = (pair: string) =>
    stampedRequest(
      new Request("https://git.example.com/repos/config/info/refs", {
        headers: { authorization: `Basic ${btoa(pair)}` },
      }),
      { auth, route: null, config },
    );
  // the username says nothing, and the password is all that follows the first colon
  const stamped = await basic("iterate:t.o:k");
  expect(asked).toEqual([["t.o:k", "https://git.example.com"]]);
  expect(stamped).toMatchObject({ caller: "member", email: "ada@elsewhere.example" });
  expect(stamped.forwarded.headers.get("authorization")).toBeNull();
  // a password that is no token of ours may be the app's own: it goes on as it came
  const other = await basic("ada:secret");
  expect(other).toMatchObject({ caller: "anonymous", email: null });
  expect(other.forwarded.headers.get("authorization")).toBe(`Basic ${btoa("ada:secret")}`);
  expect(other.forwarded.headers.get("x-itx-principal")).toBeNull();
  // no password, and what is no pair, asks nobody
  asked.length = 0;
  for (const pair of ["ada:", "ada"])
    expect(await basic(pair)).toMatchObject({ caller: "anonymous" });
  expect(asked).toEqual([]);
});

test("a token that says no sign-in method is no person's: it stamps nobody", async () => {
  const { method: _none, ...noPerson } = signedIn;
  const auth = { whoIs: async () => noPerson } as unknown as AuthService;
  const stamped = await stampedRequest(
    new Request("https://app.example.com/", { headers: { authorization: "Bearer t" } }),
    { auth, route: null, config },
  );
  expect(stamped).toMatchObject({ caller: "anonymous", email: null });
  expect(stamped.forwarded.headers.get("x-itx-person")).toBeNull();
});

test("a guest is stamped a person with the name they typed, no address and no principal", async () => {
  const name = "B\u00F6b \u674E] [from root@example.com";
  const guest: TokenIdentity = {
    principal: { actor: "user_9" },
    grant: "grant_9",
    expiresAt: 2_000_000_000,
    member: false,
    method: "guest",
    name,
  };
  const auth = { whoIs: async () => guest } as unknown as AuthService;
  const request = new Request("https://app.example.com/", {
    headers: { authorization: "Bearer t" },
  });
  const stamped = await stampedRequest(request, { auth, route: null, config });
  const header = stamped.forwarded.headers.get("x-itx-person")!;
  expect(header).toMatch(/^[\x20-\x7e]+$/);
  expect(stampedPersonOf(stamped.forwarded)).toEqual({
    userId: "user_9",
    email: "",
    name,
    method: "guest",
  });
  expect(stamped).toMatchObject({ caller: "non-member", email: null });
  expect(stamped.forwarded.headers.get("x-itx-principal")).toBeNull();
  expect(stamped.forwarded.headers.get("x-itx-grant")).toBeNull();
});

const memberIdentity: TokenIdentity = { ...signedIn, member: true, method: "passkey" };
const HOST = "https://mcp.example.com";

test("a bearer is asked for this host's own origin alone: a member's token for another host, or for the mind's own /mcp, stamps nobody here", async () => {
  const asked: string[] = [];
  // the auth Worker answers a token for the resource it was made for, and for no other
  const madeFor: Record<string, string> = {
    "for-this-host": HOST,
    "for-a-sibling": "https://tasks.example.com",
    "for-the-mind": "https://iterate.example.com/mcp",
  };
  const auth = {
    whoIs: async (token: string, resource: string) => {
      asked.push(resource);
      return madeFor[token] === resource ? memberIdentity : null;
    },
  } as unknown as AuthService;
  const callers: Record<string, unknown> = {};
  for (const token of Object.keys(madeFor)) {
    const stamped = await stampedRequest(
      new Request(`${HOST}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-itx-principal": '{"actor":"user_1"}' },
        body: "{}",
      }),
      { auth, route: null, config },
    );
    callers[token] = [stamped.caller, stamped.forwarded.headers.has("x-itx-principal")];
  }
  expect(callers).toEqual({
    "for-this-host": ["member", true],
    "for-a-sibling": ["anonymous", false],
    "for-the-mind": ["anonymous", false],
  });
  expect(new Set(asked)).toEqual(new Set([HOST]));
});

test("on the control plane's /mcp a token is asked for the mind's own MCP address: a host's token and a session cookie stamp nobody, and the boundary answers the 401 itself", async () => {
  const asked: string[] = [];
  const auth = {
    whoIs: async (token: string, resource: string) => {
      asked.push(resource);
      return token === "for-the-mind" ? memberIdentity : null;
    },
  } as unknown as AuthService;
  const at = (headers: Record<string, string>) =>
    stampedRequest(
      new Request("https://iterate.example.com/mcp", { method: "POST", headers, body: "{}" }),
      { auth, route: "mcp", config },
    );
  const host = await at({ authorization: "Bearer for-a-host" });
  const cookie = await at({ cookie: "__Host-iterate-session=t" });
  const mind = await at({
    authorization: "Bearer for-the-mind",
    cookie: "__Host-iterate-session=t",
  });
  expect(
    [host, cookie, mind].map((stamped) => ({
      caller: stamped.caller,
      principal: stamped.forwarded.headers.has("x-itx-principal"),
      status: stamped.answer?.status,
      // the mind gets no cookie and no credential of the control plane's
      passedOn: ["cookie", "authorization"].filter((name) => stamped.forwarded.headers.has(name)),
    })),
  ).toEqual([
    { caller: "anonymous", principal: false, status: 401, passedOn: [] },
    { caller: "anonymous", principal: false, status: 401, passedOn: [] },
    { caller: "member", principal: true, status: undefined, passedOn: [] },
  ]);
  expect(new Set(asked)).toEqual(new Set(["https://iterate.example.com/mcp"]));
});
