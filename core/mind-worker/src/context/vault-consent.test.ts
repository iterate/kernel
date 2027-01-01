import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { vaultClientUrl } from "iterate/secret-placeholder";
import { expect, test } from "vitest";

// Exercise the actual Worker RPC hop. Node Request accepts redirect modes that workerd rejects.
async function worker(name: string, source: string, bindings: Record<string, unknown>) {
  const contents = (await build({
    stdin: { resolveDir: new URL("../../../", import.meta.url).pathname, contents: source },
    bundle: true, write: false, platform: "neutral", format: "esm", target: "es2022",
    mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
  })).outputFiles[0]!.text;
  return { config: {
    name, compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm" as const, contents } } },
    ...bindings,
  } };
}

test("the vault owns consent and redirects, the application sees only the policy query", async () => {
  const host = "iterate.example.com";
  const ITERATE = { type: "text", value: JSON.stringify({
    mindId: "a".repeat(64), controlPlaneHostname: host, zones: ["example.com"],
    ownerEmails: ["owner@example.net"], topology: "full-cloudflare",
  }) };
  const door = await worker("door", `
    import { boundaryResponse } from "./boundary-worker/src/http.ts";
    export default { async fetch(req, env, ctx) {
      if (req.method === "PUT") {
        await env.SECRETS.secret("/secrets/app", "set", await req.json());
        return new Response("ready");
      }
      return boundaryResponse(req, env, ctx, {
        async fetch(query) {
          if (query.url !== "https://app.example.com/policy" ||
              query.headers.get("x-itx-oauth-policy") !== "/secrets/app" ||
              (await query.json()).loan !== "sample") throw Error("unexpected policy");
          return Response.json({ scope: "read" });
        }
      });
    } };`, { env: { ITERATE, SECRETS: { type: "worker", worker: "vault", exportName: "Secrets" } } });
  const vault = await worker("vault", 'export { default } from "./secrets-worker/src/worker.ts"; export * from "./secrets-worker/src/worker.ts";', {
    env: {
      ITERATE, ITERATE__AT_REST_KEY: { type: "text", value: "test-only" },
      ITERATE__CLOUDFLARE_REALTIME: { type: "text", value: JSON.stringify({
        sfu: { refusal: "disabled" }, turn: { refusal: "disabled" },
      }) },
      SECRET: { type: "durable-object", worker: "vault", exportName: "SecretDurableObject" },
      APPROVALS: { type: "durable-object", worker: "vault", exportName: "ApprovalsIndex" },
    },
    exports: {
      Secrets: { type: "worker" }, SecretDurableObject: { type: "durable-object", storage: "sqlite" },
      ApprovalsIndex: { type: "durable-object", storage: "sqlite" },
    },
  });
  const runtime = new Miniflare({ workers: [door, vault] });
  try {
    const endpoint = vaultClientUrl(host, "/secrets/app");
    const config = JSON.stringify({
      clientId: "app", clientAuth: "client_secret_post", policy: "https://app.example.com/policy",
      authorizationEndpoint: "https://provider.example/auth", tokenEndpoint: "https://provider.example/token",
      urls: ["https://api.example"],
    });
    const setup = await runtime.dispatchFetch(endpoint, { method: "PUT", body: JSON.stringify({
      operations: ["oauthClient"], material: { config, clientSecret: "test-only" },
      urls: ["https://provider.example", "https://api.example"],
    }) });
    expect(setup.status).toBe(200);
    const query = new URLSearchParams({
      scope: "read", client_id: "sample", redirect_uri: "https://iterate.other.example/secrets/oauth/callback",
      response_type: "code", state: "state", code_challenge: "a".repeat(43), code_challenge_method: "S256",
    });
    const consent = await runtime.dispatchFetch(endpoint + "/authorize?" + query, { redirect: "manual" });
    expect(consent.status).toBe(302);
    const target = new URL(consent.headers.get("location")!);
    expect(target.origin).toBe("https://provider.example");
    expect(target.searchParams.get("redirect_uri")).toBe(endpoint + "/callback");
    const callback = endpoint + "/callback?state=" + target.searchParams.get("state") + "&code=private-code";
    const back = await runtime.dispatchFetch(callback, {
      redirect: "manual", headers: { cookie: consent.headers.get("set-cookie")!.split(";")[0]! },
    });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).not.toContain("private-code");
  } finally {
    await runtime.dispose();
  }
});
