import { worker } from "./fixtures/worker.ts";
import { Miniflare } from "miniflare";
import { vaultClientUrl } from "iterate/secret-placeholder";
import { expect, test } from "vitest";

// Exercise the actual Worker RPC hop. Node Request accepts redirect modes that workerd rejects.
test.each(["full-cloudflare", "external-mind-connects-into-cloudflare-boundary"])(
  "the vault owns redirects and only the policy query reaches the mind via %s", async topology => {
  const host = "iterate.example.com";
  const ITERATE = { type: "text", value: JSON.stringify({
    mindId: "a".repeat(64), controlPlaneHostname: host, zones: ["example.com"],
    ownerEmails: ["owner@example.net"], topology,
  }) };
  const door = await worker("door", `
    import { boundaryResponse } from "./boundary-worker/src/http.ts";
    import { mindTransportOf } from "./boundary-worker/src/mind-transport.ts";
    export default { async fetch(req, env, ctx) {
      if (req.method === "PUT") {
        await env.SECRETS.secret("/secrets/app", "set", await req.json());
        return new Response("ready");
      }
      const app = {
        async fetch(query) {
          if (query.url !== "https://app.example.com/policy" ||
              query.headers.get("x-itx-oauth-policy") !== "/secrets/app" ||
              (await query.json()).loan !== "sample") throw Error("unexpected policy");
          return Response.json({ scope: "read" });
        }
      };
      const mind = mindTransportOf({ ...env, MIND: app, PROVIDED_MIND: { getByName: () => app } });
      return boundaryResponse(req, env, ctx, mind);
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
    const alias = topology === "full-cloudflare" ? "https://app.example.com/clients/app/callback" : undefined;
    const config = JSON.stringify({
      callback: alias,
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
    expect(target.searchParams.get("redirect_uri")).toBe(alias ?? endpoint + "/callback");
    let callback = target.searchParams.get("redirect_uri") + "?state=" + target.searchParams.get("state") + "&code=private-code";
    if (alias) {
      const handoff = await runtime.dispatchFetch(callback, { redirect: "manual" });
      expect(handoff.status).toBe(303);
      expect(handoff.headers.get("referrer-policy")).toBe("no-referrer");
      callback = handoff.headers.get("location")!;
      expect(callback.split("?")[0]).toBe(endpoint + "/callback");
    }
    expect((await runtime.dispatchFetch(callback, { redirect: "manual" })).status).toBe(403);
    const back = await runtime.dispatchFetch(callback, {
      redirect: "manual", headers: { cookie: consent.headers.get("set-cookie")!.split(";")[0]! },
    });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).not.toContain("private-code");
  } finally {
    await runtime.dispose();
  }
});
