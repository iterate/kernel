import { SECRET_USE_HEADER } from "iterate/secret-placeholder";
import { meldAuthorizationOf, meldSecretPathOf } from "iterate/simple-identity";
import type { AuthService, SecretsService } from "iterate/workers";
import { expect, test, vi } from "vitest";
import type { Env } from "./env.ts";
import { Door } from "./rpc.ts";

function makeDoor(overrides: Partial<Env> = {}, identity?: "simple") {
  const env = {
    ITERATE: JSON.stringify({
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.self.example",
      zones: ["self.example"],
      ownerEmails: ["owner@elsewhere.example"],
      topology: "full-cloudflare",
      ...(identity && { identity }),
    }),
    AUTH: {
      approveMeld: vi.fn(async () => {}),
    } as unknown as AuthService,
    SECRETS: {
      listSecrets: vi.fn(async () => []),
      secret: vi.fn(async () => ({ result: { path: "/secrets/x" }, facts: [] })),
    } as unknown as SecretsService,
    SECRET_USE: {
      fetch: vi.fn(async () => new Response("ok")),
    } as unknown as Fetcher,
    ...overrides,
  } as unknown as Env;
  const ctx = { props: {} } as unknown as ExecutionContext;
  const door = new Door(ctx, env);
  Object.assign(door, { ctx, env });
  return { door, env };
}

test("Door approves a meld and uses the caller’s vault for simple-mind fetch", async () => {
  const { door, env } = makeDoor({}, "simple");
  expect("signForMind" in door).toBe(false);
  await door.approveMeld("https://iterate.peer.example/oauth2/auth?x=1");
  expect(env.AUTH.approveMeld).toHaveBeenCalledWith(
    "https://iterate.peer.example/oauth2/auth?x=1",
  );

  const response = await door.fetchForMind(
    "iterate.peer.example",
    new Request("https://iterate.peer.example/api/ping", { method: "POST", body: "hi" }),
  );
  expect(response.status).toBe(200);
  const forwarded = vi.mocked(env.SECRET_USE.fetch).mock.calls[0]?.[0] as Request;
  expect(forwarded.headers.get(SECRET_USE_HEADER)).toBe(meldSecretPathOf("iterate.peer.example"));
  expect(forwarded.headers.get("authorization")).toBe(meldAuthorizationOf("iterate.peer.example"));
});
