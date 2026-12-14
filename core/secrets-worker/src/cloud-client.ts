import type { CloudClientName } from "iterate/api";
import { codedError, leavingTheStack } from "iterate/lib";
import { isMindControlPlaneHostname } from "iterate/signed";
import * as v from "valibot";
import { originsOf, sha256Hex } from "./secrets.ts";

/** The header a brokered request carries: base64url of the signed statement's JSON. Workers Logs
 *  keep a header whole unless its name holds auth, key, secret, token or jwt (then "REDACTED"); the
 *  Cloud's Worker reads this name first and `iterate-statement` still (cloud-clients worker.ts). */
const STATEMENT_HEADER = "iterate-auth-statement";

const CloudClient = v.object({
  clientId: v.pipe(v.string(), v.minLength(1)),
  authorizationEndpoint: v.pipe(
    v.string(),
    v.url(),
    v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
  ),
  beginEndpoint: v.optional(v.pipe(v.string(), v.url())),
  redirectUri: v.pipe(v.string(), v.url()),
  tokenEndpoint: v.pipe(v.string(), v.url()),
  urls: v.pipe(v.array(v.pipe(v.string(), v.url())), v.minLength(1)),
  scopes: v.optional(v.array(v.string())),
  installUrl: v.optional(
    v.pipe(
      v.string(),
      v.url(),
      v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
    ),
  ),
  installationTokenEndpoint: v.optional(v.pipe(v.string(), v.url())),
});
export type CloudClient = v.InferOutput<typeof CloudClient> & {
  name: string;
  mind?: string;
};

export async function cloudClientOf(origin: string, name: string): Promise<CloudClient> {
  // a redirect is no answer, and is refused below: workerd follows one or hands it back
  const answer = await fetch(`${origin}/.well-known/iterate-cloud`, { redirect: "manual" });
  const facts: unknown = answer.ok ? await answer.json().catch(() => null) : null;
  const parsed = v.safeParse(
    v.object({ clients: v.record(v.string(), v.unknown()), mind: v.optional(v.string()) }),
    facts,
  );
  const client = v.safeParse(CloudClient, (parsed.success ? parsed.output : undefined)?.clients[name]);
  if (!client.success)
    throw codedError(
      "INVALID_INPUT",
      `secrets: the Cloud at ${origin} has no client ${JSON.stringify(name)}${parsed.success ? ` (it has ${Object.keys(parsed.output.clients).join(", ") || "none"})` : ""}`,
    );
  const { beginEndpoint, redirectUri, tokenEndpoint, installationTokenEndpoint } = client.output;
  const own = [beginEndpoint, redirectUri, tokenEndpoint, installationTokenEndpoint];
  if (own.some((url) => url && new URL(url).origin !== origin))
    throw codedError("INVALID_INPUT", `secrets: the Cloud at ${origin} names another host as its own`);
  const mind = (parsed.success ? parsed.output : undefined)?.mind;
  return { ...client.output, name, ...(mind && isMindControlPlaneHostname(mind) && { mind }) };
}

export function cloudPinRefusal(urls: readonly string[], client: CloudClient): string | null {
  const hosts = originsOf(client.urls);
  const outside = urls.filter((url) => !hosts.includes(url));
  if (!outside.length) return null;
  return `secrets: the Cloud's client ${client.name} mints this secret's token, which goes to ${hosts.join(", ")} alone, not ${outside.join(", ")}`;
}

export async function cloudOffered(origin: string): Promise<{ origin: string; clients: string[] }> {
  const answer = await fetch(`${origin}/.well-known/iterate-cloud`, { redirect: "manual" }).catch(() => null);
  const parsed = v.safeParse(
    v.object({ clients: v.record(v.string(), v.unknown()) }),
    answer?.ok ? await answer.json().catch(() => null) : null,
  );
  return { origin, clients: Object.keys((parsed.success ? parsed.output : undefined)?.clients || {}) };
}

export type StatementSigner = (input: {
  path: string;
  type: string;
  payload: Record<string, unknown>;
  expiresInSeconds: number;
}) => Promise<{ statement: string; signature: unknown }>;

export function brokered(
  sign: StatementSigner,
  origin: string,
  name: string,
  type: string,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (new URL(request.url).origin !== origin)
      throw new Error(`the broker ${new URL(request.url).origin} is not this secret's Cloud`);
    const body = await request.clone().text();
    const signed = await sign({
      path: "/",
      type,
      payload: {
        audience: origin,
        client: name,
        path: new URL(request.url).pathname,
        body: await sha256Hex(body),
      },
      expiresInSeconds: 300,
    });
    const headers = new Headers(request.headers);
    headers.set(STATEMENT_HEADER, Buffer.from(JSON.stringify(signed)).toString("base64url"));
    // never followed: the statement and a sealed token go to the Cloud's own host alone
    return fetch(leavingTheStack(new Request(request, { headers, redirect: "manual" })));
  };
}

export function brokeredByMeld(
  bearer: (mind: string, url: string) => Promise<string>,
  origin: string,
  name: string,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (new URL(request.url).origin !== origin)
      throw new Error(`the broker ${new URL(request.url).origin} is not this secret's Cloud`);
    const { mind } = await cloudClientOf(origin, name);
    if (!mind)
      throw new Error(
        `the Cloud at ${origin} names no mind of its own, and this mind has no key to sign with: it cannot ask that Cloud`,
      );
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${await bearer(mind, request.url)}`);
    return fetch(leavingTheStack(new Request(request, { headers, redirect: "manual" })));
  };
}

export function askOf(request: Request, client: CloudClientName | undefined) {
  const url = new URL(request.url);
  return client &&
    url.origin === client.origin &&
    url.pathname.startsWith(`/clients/${client.cloud}/ask/`)
    ? client
    : null;
}
