// guest-sign-in.test.ts — A GUEST'S SIGN-IN IN A STORAGE BLIP (./guest-sign-in.ts): D1's "Network
// connection lost" once is retried and the guest comes in; a blip that lasts is a 503 page whose
// "Try again" leads back to the form.
import { HOST_SESSION_PREFIX } from "iterate/workers";
import { expect, test } from "vitest";
import { authResponse } from "./http.ts";
import { sqliteStack } from "./test-support/index.ts";

const unescaped = (href: string) => href.replaceAll("&#38;", "&");

const ISSUER = "https://iterate.example.com";
const APP = "https://guestbook.example.com";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

test("a lost D1 connection in a guest's sign-in is tried once more, then answered as a 503 page that leads back to the form", async () => {
  const { env } = sqliteStack();
  // the app takes guests, and its own sign-in asks (./asking-app.ts)
  await env.OAUTH_KV.put(`iterate-host-client:${new URL(APP).host}`, "client-1");
  await env.OAUTH_KV.put(
    `iterate-app-description:${new URL(APP).host}`,
    JSON.stringify({
      name: null,
      icon: null,
      members: false,
      signIn: ["guest"],
      askAfter: Date.now() + 60_000,
    }),
  );
  const next = `/oauth2/auth?${new URLSearchParams({
    client_id: "client-1",
    redirect_uri: `${APP}${HOST_SESSION_PREFIX}callback`,
    resource: APP,
  })}`;
  const batch = env.DB.batch.bind(env.DB);
  let failures = 0;
  env.DB.batch = (async (statements) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("D1_ERROR: Network connection lost.");
    }
    return batch(statements);
  }) as typeof env.DB.batch;

  const signIn = async () => {
    const form = await authResponse(
      new Request(`${ISSUER}/sign-in/guest?${new URLSearchParams({ next })}`),
      env,
      ctx,
    );
    const html = await form.text();
    const action = unescaped(html.match(/<form method="post" action="([^"]+)"/)![1]!);
    const state = html.match(/name="state" value="([^"]+)"/)![1]!;
    return authResponse(
      new Request(`${ISSUER}${action}`, {
        method: "POST",
        headers: {
          origin: ISSUER,
          cookie: form.headers.get("set-cookie")!.split(";")[0]!,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ state, next, name: "Bob" }),
      }),
      env,
      ctx,
    );
  };

  failures = 1;
  const retried = await signIn();
  expect(retried.status).toBe(303);
  expect(retried.headers.get("location")).toBe(next);

  failures = 2;
  const blip = await signIn();
  expect(blip.status).toBe(503);
  expect(blip.headers.get("retry-after")).toBe("5");
  const again = unescaped((await blip.text()).match(/<a href="([^"]+)">Try again<\/a>/)![1]!);
  expect(new URL(again, ISSUER).searchParams.get("next")).toBe(next);
  expect((await authResponse(new Request(new URL(again, ISSUER)), env, ctx)).status).toBe(200);
}, 10_000);
