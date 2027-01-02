import { Miniflare } from "miniflare";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { ITX_PERSON_HEADER, ITX_PRINCIPAL_HEADER } from "iterate/principal";
import type { SecretsService } from "iterate/workers";
import { signedByStack } from "../../../../auth-worker/src/stack-key.ts";
import { verifiedStatement } from "../../../../auth-worker/src/keys.ts";
import { localIdentities, registered } from "../../../../auth-worker/src/test-support/registered.ts";
import { worker } from "./worker.ts";

let serial = 0;

// In-process auth stacks use temporary SQLite databases. The vaults, DOs, profile
// loader and exchange run in workerd. All network exits terminate at test bindings.
export async function vaultPair() {
  const n = ++serial;
  const owner = await registered(`issuer-${n}.example`), guest = await registered(`borrower-${n}.example`);
  const edges = {
    drop: false,
    invalidDigest: false,
    provider: async (_req: Request): Promise<Response> => { throw Error("unexpected provider call"); },
    policy: async (_req: Request): Promise<Response> => { throw Error("unexpected policy call"); },
  };
  const driver = await worker("driver", `
    import { WorkerEntrypoint } from "cloudflare:workers";
    import { SECRET_USE_HEADER } from "./lib/src/secret-placeholder.ts";
    export class Auth extends WorkerEntrypoint {
      async sign(input) { return (await this.env.SIGN.fetch("https://test.example", {method:"POST",body:JSON.stringify(input)})).json() }
      async verify(input) { return (await this.env.VERIFY.fetch("https://test.example", {method:"POST",body:JSON.stringify(input)})).json() }
    }
    export class Egress extends WorkerEntrypoint {
      async fetch(req) {
        if (new URL(req.url).hostname !== this.env.HOST) return this.env.PROVIDER.fetch(req);
        const response = await this.env.issuer.exchange(req, query => this.env.POLICY.fetch(query));
        if (response.ok && await (await this.env.DROP.fetch("https://test.example")).json()) {
          await response.body.cancel();
          return new Response(null, { status: 502 });
        }
        return response;
      }
    }
    export default { async fetch(req, env) {
      if (req.method === "POST") {
        const { path, url, field } = await req.json();
        return env.USE.fetch(new Request(url, {headers:{
          [SECRET_USE_HEADER]: path, authorization: 'Bearer getSecret(' + JSON.stringify(path) + ', { field: ' + JSON.stringify(field) + ' })',
        }}));
      }
      if (req.method === "PUT") {
        const [side, ...args] = JSON.parse(await req.text(), (_, v) => v?.__bytes ? Uint8Array.from(v.__bytes) : v);
        try { return Response.json(await env[side].secret(...args)); }
        catch (error) { return Response.json({ code: error.code, message: error.message }, { status: 400 }); }
      }
      req = new Request(req);
      req.headers.set("sec-fetch-mode", "navigate");
      req.headers.set("sec-fetch-dest", "document");
      return new URL(req.url).hostname === env.HOST
        ? env.issuer.exchange(req, query => env.POLICY.fetch(query))
        : env.borrower.fetch(req);
    } };`, {
    env: {
      USE: { type: "worker", worker: "borrower", exportName: "SecretUse" },
      DROP: { type: "fetcher", handler: () => Response.json(edges.drop) },
      HOST: { type: "text", value: owner.hostname },
      issuer: { type: "worker", worker: "issuer", exportName: "Secrets" },
      borrower: { type: "worker", worker: "borrower", exportName: "Secrets" },
      POLICY: { type: "fetcher", handler: (r: Request) => edges.policy(r) },
      PROVIDER: { type: "fetcher", handler: (r: Request) => edges.provider(r) },
      SIGN: { type: "fetcher", handler: async (r: Request) => {
        const input = await r.json<Parameters<typeof signedByStack>[1]>();
        if (edges.invalidDigest) input.payload = { ...input.payload, digest: "0".repeat(64) };
        return Response.json(await signedByStack(guest.env, input));
      } },
      VERIFY: { type: "fetcher", handler: async (r: Request) => Response.json(await verifiedStatement(owner.env, await r.json(), { exchange: true })) },
    },
    exports: { Auth: { type: "worker" }, Egress: { type: "worker" } },
  });
  const vault = (name: string, { hostname, mindId }: typeof guest) => worker(name, 'export * from "./secrets-worker/src/worker.ts"; export { default } from "./secrets-worker/src/worker.ts"', {
    env: {
      ITERATE: { type: "text", value: JSON.stringify({ mindId, controlPlaneHostname: hostname, zones: [hostname.slice(8)],
        ownerEmails: ["member@example.com"], topology: "full-cloudflare" }) },
      ITERATE__AT_REST_KEY: { type: "text", value: "test-" + name },
      ITERATE__CLOUDFLARE_REALTIME: { type: "text", value: JSON.stringify({ sfu: { refusal: "disabled" }, turn: { refusal: "disabled" } }) },
      LOADER: { type: "worker-loader" },
      AUTH: { type: "worker", worker: "driver", exportName: "Auth" },
      EGRESS_GATEWAY: name === "issuer" ? { type: "fetcher", handler: (r: Request) => edges.provider(r) }
        : { type: "worker", worker: "driver", exportName: "Egress" },
      SECRET: { type: "durable-object", worker: name, exportName: "SecretDurableObject" },
      APPROVALS: { type: "durable-object", worker: name, exportName: "ApprovalsIndex" },
    },
    exports: {
      SecretUse: { type: "worker" }, Secrets: { type: "worker" }, SecretDurableObject: { type: "durable-object", storage: "sqlite" },
      ApprovalsIndex: { type: "durable-object", storage: "sqlite" },
    },
  });
  const runtime = new Miniflare({ workers: [driver, await vault("issuer", owner), await vault("borrower", guest)] });
  const call = async (...args: unknown[]) => {
    const body = JSON.stringify(args, (_, v) => v instanceof Uint8Array ? { __bytes: [...v] } : v);
    const response = await runtime.dispatchFetch("https://test.example", { method: "PUT", body });
    if (response.ok) return response.json();
    const { code, message } = await response.json() as { code?: string; message: string };
    throw Object.assign(Error(message), { code });
  };
  const visit = async (url: string, cookie = "") => runtime.dispatchFetch(url, { redirect: "manual", headers: {
    accept: "text/html", cookie, [ITX_PRINCIPAL_HEADER]: JSON.stringify({ actor: "member" }),
    [ITX_PERSON_HEADER]: JSON.stringify({ userId: "member", method: "email", name: "Member", email: "member@example.com" }),
  } });
  const consent = async (path: string, options: object) => {
    const { result } = await call("borrower", path, "beginOAuth", options) as { result: { authorizationUrl: string } };
    const start = await visit(result.authorizationUrl);
    const cookie = (res: typeof start) => res.headers.get("set-cookie")!.split(";")[0]!;
    const link = (await start.text()).match(/<a class="button" href="([^"]+)">Continue<\/a>/)![1]!.replaceAll("&#38;", "&");
    const approval = await visit((await visit(link, cookie(start))).headers.get("location")!);
    const upstream = new URL(approval.headers.get("location")!);
    const back = new URL(upstream.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", upstream.searchParams.get("state")!);
    back.searchParams.set("code", "synthetic-code");
    const handoff = await visit(back.href, cookie(approval));
    const callback = handoff.headers.get("location")!;
    return { back, upstream, callback, complete: () => visit(callback, cookie(start)) };
  };
  return { consent, host: owner.hostname, owner: owner.mindId,
    use: (path: string, url: string, field = "accessToken") => runtime.dispatchFetch("https://test.example", { method: "POST", body: JSON.stringify({ path, url, field }) }), peer: { actor: guest.mindId, hostname: guest.hostname },
    edges, call, visit, identity: localIdentities(owner, guest),
    listSecrets: async () => (await runtime.getBindings<{ borrower: SecretsService }>("driver")).borrower.listSecrets(),
    facts: (res: Response) => decodeFacts(res.headers.get(FACTS_HEADER)!),
    async dispose() { await runtime.dispose(); owner.db.close(); guest.db.close(); },
  };
}
