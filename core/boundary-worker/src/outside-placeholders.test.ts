// A PLACEHOLDER FROM OUTSIDE NEVER REACHES A MIND'S CODE IN A HEADER (iterate/secret-placeholder
// `withoutOutsidePlaceholders`): a header that holds one is taken off, of `cookie` only its pairs
// that hold one, on every hostname. No URL is refused.
import type { AuthService } from "iterate/workers";
import { expect, test } from "vitest";
import { boundaryResponse, type MindTransport } from "./http.ts";

const PLACEHOLDER = 'getSecret("/secrets/openai")';

test("each header that holds a placeholder, as written, percent-encoded or inside a Basic credential, is taken off, and the rest of the request arrives", async () => {
  const stack = stackOf();
  const answer = await stack.answered("https://app.example.com/relay", {
    method: "POST",
    body: "the body",
    headers: {
      "x-literal": `Bearer ${PLACEHOLDER}`,
      "x-encoded": "getSecret(%22/secrets/openai%22)",
      "x-basic": `Basic ${btoa(`user:${PLACEHOLDER}`)}`,
      "x-plain": "kept",
      authorization: `Basic ${btoa("user:password")}`,
    },
  });
  expect(answer).toMatchObject({ status: 200 });
  expect(stack).toMatchObject({
    reached: [
      {
        url: "https://app.example.com/relay",
        body: "the body",
        headers: expect.objectContaining({
          "x-plain": "kept",
          // an ordinary Basic credential with no placeholder passes untouched
          authorization: `Basic ${btoa("user:password")}`,
        }),
      },
    ],
  });
  const arrived = stack.reached[0]?.headers ?? {};
  for (const name of ["x-literal", "x-encoded", "x-basic"])
    expect(arrived).not.toHaveProperty(name);
});

test("of the cookie header only the pairs that hold a placeholder go: the session and every other cookie arrive", async () => {
  const stack = stackOf();
  await stack.answered("https://app.example.com/", {
    headers: { cookie: `app=kept; tossed=${PLACEHOLDER}; other=too` },
  });
  expect(stack.reached[0]?.headers).toMatchObject({ cookie: "app=kept; other=too" });
  const only = stackOf();
  await only.answered("https://app.example.com/", { headers: { cookie: `tossed=${PLACEHOLDER}` } });
  expect(only.reached[0]?.headers).not.toHaveProperty("cookie");
});

test("a cookie header that still names a secret once its pairs are taken out, by egress's own reading, goes whole", async () => {
  const basic = `Basic ${btoa(`u:${PLACEHOLDER}`)}`;
  for (const [cookie, arrives] of [
    // a ";" inside a quoted value: what is left names no secret, so it arrives
    [`b="left;${PLACEHOLDER}"; a=1`, 'b="left; a=1'],
    // a ";" inside the placeholder's field: each piece alone names none, the rebuilt header does
    [`x=getSecret("/secrets/openai", { field: "a;b" }); a=1`, undefined],
    // the whole header as one Basic credential
    [basic, undefined],
  ] as const) {
    const stack = stackOf();
    await stack.answered("https://app.example.com/", { headers: { cookie } });
    expect({ cookie, arrives: stack.reached[0]?.headers.cookie }).toEqual({ cookie, arrives });
  }
});

test("on the control plane the auth Worker's session survives a split placeholder beside it; two __Host- pairs a host planted itself leave no cookie", async () => {
  const split = `x=getSecret("/secrets/openai", { field: "a;b" })`;
  const issuer = "__Host-iterate-auth-session=issuer-token";
  const stack = stackOf();
  await stack.answered("https://iterate.example.com/auth/x", {
    headers: { cookie: `${issuer}; app=1; ${split}` },
  });
  expect(stack.reachedAuth[0]).toMatchObject({ cookie: issuer });
  const own = stackOf();
  await own.answered("https://iterate.example.com/auth/x", {
    headers: { cookie: `__Host-a=getSecret("/secrets/openai", { field: "a;__Host-b=b" })` },
  });
  expect(own.reachedAuth[0]).not.toHaveProperty("cookie");
});

function stackOf() {
  const tokens: string[] = [];
  const reached: { url: string; body: string; headers: Record<string, string> }[] = [];
  const reachedAuth: Record<string, string>[] = [];
  const env = {
    ITERATE: JSON.stringify({
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.example.com",
      zones: ["example.com"],
      ownerEmails: ["ada@elsewhere.example"],
      topology: "full-cloudflare",
    }),
    AUTH: {
      fetch: async (request: Request) => {
        reachedAuth.push(Object.fromEntries(request.headers));
        return new Response("the auth Worker's");
      },
      whoIs: async () => null,
    } as Partial<AuthService>,
  } as Parameters<typeof boundaryResponse>[1];
  const mind = {
    fetch: async (request: Request) => {
      reached.push({
        url: request.url,
        body: await request.text(),
        headers: Object.fromEntries(request.headers),
      });
      return new Response("the mind's own");
    },
    append: async () => {},
  } as Partial<MindTransport> as MindTransport;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return {
    reached,
    reachedAuth,
    tokens,
    answered: (url: string, init: RequestInit = {}) =>
      boundaryResponse(new Request(url, init), env, ctx, mind),
  };
}

test("the public app route cannot receive a vault policy stamp from the network", async () => {
  const stack = stackOf();
  await stack.answered("https://app.example.com/clients/example/policy", {
    method: "POST", headers: { "x-itx-oauth-policy": "/secrets/client" }, body: "{}",
  });
  expect(stack.reached).toHaveLength(1);
  expect(stack.reached[0].headers).not.toHaveProperty("x-itx-oauth-policy");
});
