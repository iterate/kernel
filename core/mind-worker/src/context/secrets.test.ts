import type { ItxHostRootContext } from "core-itx";
import type { Door } from "iterate/workers";
import { expect, test, vi } from "vitest";
import { SECRETS_ROOT_DESCRIPTION, secretsRoot } from "./secrets.ts";

test("secretsRoot exposes generic OAuth and secret operations without Cloud-specific APIs", async () => {
  const appended: { path: string; events: unknown[] }[] = [];
  const secretCalls: [string, string, unknown][] = [];
  const approveMeld = vi.fn(async () => {});
  const context = {
    path: "/apps/demo",
    caller: () => ({}),
    context: (path: string) => ({
      append: async (...events: unknown[]) => {
        appended.push({ path, events });
        return [];
      },
    }),
  } as unknown as ItxHostRootContext;
  const door = {
    secret: async (path: string, verb: string, input: unknown) => {
      secretCalls.push([path, verb, input]);
      if (verb === "beginOAuth")
        return {
          result: { authorizationUrl: "https://iterate.example/secrets/oauth/start?x=1", nonce: "n1" },
          facts: [],
        };
      return { result: { path }, facts: [] };
    },
    listSecrets: async () => [],
    approveMeld,
  } as unknown as Door;

  const root = secretsRoot(context, door);
  expect("cloud" in root).toBe(false);
  expect("refreshGrants" in root).toBe(false);
  expect(SECRETS_ROOT_DESCRIPTION).not.toContain("cloud(origin)");
  expect(SECRETS_ROOT_DESCRIPTION).not.toContain("refreshGrants()");

  const started = await root.beginOAuth("/secrets/github", {
    authorizationEndpoint: "https://oauth.service.example/authorize",
    tokenEndpoint: "https://oauth.service.example/token",
    clientId: "client-1",
    urls: ["https://api.github.com"],
  });
  expect(started).toEqual({
    authorizationUrl: "https://iterate.example/secrets/oauth/start?x=1",
    nonce: "n1",
  });
  expect(secretCalls).toEqual([
    [
      "/secrets/github",
      "beginOAuth",
      {
        authorizationEndpoint: "https://oauth.service.example/authorize",
        tokenEndpoint: "https://oauth.service.example/token",
        clientId: "client-1",
        urls: ["https://api.github.com"],
      },
    ],
  ]);

  await root.approveMeld("https://iterate.peer.example/oauth2/auth?client_id=test");
  expect(approveMeld).toHaveBeenCalledWith(
    "https://iterate.peer.example/oauth2/auth?client_id=test",
  );
  expect(appended).toEqual([]);
});
