import { vaultClientUrl } from "iterate/secret-placeholder";
import { expect, test, vi } from "vitest";
import { exchangeClient } from "./oauth-exchange.ts";
import { oauthProfile } from "./oauth-profile.ts";
import { normalizeSecretRecord, refreshSecretMaterial } from "./secrets.ts";

const endpoint = vaultClientUrl("iterate.host.example", "/secrets/client");
const origin = "https://service.example";
const config = JSON.stringify({
  urls: [origin], authorizationEndpoint: origin + "/authorize", tokenEndpoint: origin + "/token",
  clientId: "example", clientAuth: "client_secret_post", policy: "https://host.example/policy",
});
const unavailable = () => { throw Object.assign(Error("private diagnostic"), { retryable: true }); };
const deps = {
  auth: { verify: unavailable }, key: "test-only", loader: {} as WorkerLoader, send: unavailable,
  client: async () => normalizeSecretRecord({ config, clientSecret: "example-secret" },
    { urls: [origin], operations: ["oauthClient"] }),
};

test("platform failures in verification and isolated profiles are distinct from denial", async () => {
  const exchange = (auth: typeof deps.auth | { verify(): Promise<{ refused: string }> }) =>
    exchangeClient(new Request(endpoint, { method: "POST", body: "{}" }), unavailable, { ...deps, auth });
  const failed = await exchange(deps.auth);
  expect(failed.status).toBe(502);
  expect(await failed.text()).toBe("{}");
  expect((await exchange({ verify: async () => ({ refused: "denied" }) })).status).toBe(403);
  const profile = (run: () => unknown) => oauthProfile(
    { get: () => ({ getEntrypoint: () => ({ run }) }) } as unknown as WorkerLoader,
    { profile: "() => null", urls: [] }, {}, [], { initial: false, requested: "" }, unavailable,
  );
  expect(await profile(unavailable)).toBeUndefined();
  expect(await profile(() => { throw Error("invalid profile"); })).toBeNull();
});

test("vault refusals carry only a bounded retry delay", async () => {
  const url = new URL(endpoint + "/authorize");
  url.search = String(new URLSearchParams({
    response_type: "code", client_id: "loan", state: "state", code_challenge_method: "S256",
    code_challenge: "a".repeat(43), redirect_uri: "https://iterate.peer.example/secrets/oauth/callback",
  }));
  const now = Date.UTC(2027, 0, 1);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const check = async (status: number, header: string, expected: string | null) => {
    const answer = await exchangeClient(new Request(url), async () => new Response("private diagnostic", {
      status, headers: { "retry-after": header },
    }), deps);
    expect(answer.headers.get("retry-after")).toBe(expected);
    expect(await answer.text()).toBe("{}");
  };
  await check(429, "private diagnostic", "30");
  await check(503, new Date(now + 7_000).toUTCString(), "7");
  await check(503, "3600", "600");
  await check(403, "3600", null);
});

test("a transport failure cannot put raw diagnostics into refresh events", async () => {
  await expect(refreshSecretMaterial({ kind: "oauth-refresh-token", tokenEndpoint: endpoint, clientAuth: "vault" },
    { refreshToken: "example", clientId: "example" }, async () => unavailable(), async () => "",
  )).rejects.toThrow(/^oauth-refresh-token: the token endpoint did not answer$/);
});
