import * as v from "valibot";
import { sha256Hex } from "./acts.ts";
import { publishedMindOf } from "./mind-identity-log.ts";
import { placeholderOf, SECRET_OAUTH_CALLBACK_PATH } from "./secret-placeholder.ts";

export const SIMPLE_IDENTITY_PATH = "/.well-known/iterate";
export const MIND_CLIENT_PATH = "/.well-known/iterate-client";
export const MELD_SCOPE = "meld";
export const MIND_SIGN_IN_SCOPE = "mind-sign-in";
export const MIND_SIGN_IN_CALLBACK_PATH = "/sign-in/mind/callback";
export const MIND_MEMBER_PATH = "/sign-in/mind/member";
export const SIMPLE_IDENTITY_MAX_BYTES = 16 * 1024;

const Hex64 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const Host = v.pipe(v.string(), v.regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/));

export const PublishedOwner = v.union([
  v.strictObject({ emailHash: Hex64 }),
  v.strictObject({ pattern: v.pipe(v.string(), v.regex(/^\*@[a-z0-9.-]{4,253}$/)) }),
]);
export type PublishedOwner = v.InferOutput<typeof PublishedOwner>;

const clientFields = {
  client_id: v.pipe(v.string(), v.url()),
  client_name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  redirect_uris: v.pipe(v.array(v.pipe(v.string(), v.url())), v.minLength(1), v.maxLength(8)),
  grant_types: v.array(v.string()),
  response_types: v.array(v.string()),
  token_endpoint_auth_method: v.literal("none"),
};
export const MindClient = v.object(clientFields);
export type MindClient = v.InferOutput<typeof MindClient>;

export const SimpleIdentity = v.object({
  version: v.literal(2),
  mind: Hex64,
  hostnames: v.pipe(v.array(Host), v.length(1)),
  owners: v.pipe(v.array(PublishedOwner), v.minLength(1), v.maxLength(64)),
  issuer: v.pipe(v.string(), v.url()),
  ...clientFields,
  log: v.optional(v.pipe(v.string(), v.url())),
});
export type SimpleIdentity = v.InferOutput<typeof SimpleIdentity>;

export const simpleMindIdOf = (hostname: string) => sha256Hex(`iterate-mind:${hostname}`);

export const ownerHashOf = (mind: string, email: string) =>
  sha256Hex(`${mind}:${email.trim().toLowerCase()}`);

export async function listsOwner(identity: Pick<SimpleIdentity, "mind" | "owners">, email: string) {
  const address = email.trim().toLowerCase();
  const at = address.indexOf("@");
  if (at < 1 || at !== address.lastIndexOf("@") || !/^[!-~]+$/.test(address)) return false;
  const hash = await ownerHashOf(identity.mind, address);
  return identity.owners.some((owner) =>
    "emailHash" in owner
      ? owner.emailHash === hash
      : owner.pattern.slice(2) === address.slice(at + 1),
  );
}

type OfMind = { controlPlaneHostname: string; identity?: "simple" };

export const mindClientIdOf = (mind: OfMind) =>
  `https://${mind.controlPlaneHostname}${mind.identity === "simple" ? SIMPLE_IDENTITY_PATH : MIND_CLIENT_PATH}`;

export function mindClientOf(mind: OfMind): MindClient {
  const origin = `https://${mind.controlPlaneHostname}`;
  return {
    client_id: mindClientIdOf(mind),
    client_name: mind.controlPlaneHostname,
    redirect_uris: [
      `${origin}${SECRET_OAUTH_CALLBACK_PATH}`,
      `${origin}${MIND_SIGN_IN_CALLBACK_PATH}`,
    ],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export async function simpleIdentityOf(config: {
  mindId: string;
  controlPlaneHostname: string;
  ownerEmails: string[];
  ownerEmailPatterns?: string[];
}): Promise<SimpleIdentity> {
  return {
    version: 2,
    mind: config.mindId,
    hostnames: [config.controlPlaneHostname],
    owners: [
      ...(await Promise.all(
        config.ownerEmails.map(async (email) => ({
          emailHash: await ownerHashOf(config.mindId, email),
        })),
      )),
      ...(config.ownerEmailPatterns || []).map((pattern) => ({ pattern })),
    ],
    issuer: `https://${config.controlPlaneHostname}`,
    ...mindClientOf({ controlPlaneHostname: config.controlPlaneHostname, identity: "simple" }),
  };
}

export type Refused = { refused: string };
export type Fetcher = (request: Request) => Promise<Response>;

async function documentAt(
  url: string,
  fetcher: Fetcher,
  timeoutMs: number,
): Promise<Refused | { json: unknown }> {
  let response: Response;
  try {
    response = await fetcher(
      new Request(url, {
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
  } catch {
    return { refused: `${new URL(url).hostname} did not answer` };
  }
  if (!response.ok) return { refused: `${new URL(url).hostname} answered ${response.status}` };
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength > SIMPLE_IDENTITY_MAX_BYTES) return { refused: "the document is too large" };
  try {
    return { json: JSON.parse(new TextDecoder().decode(body)) as unknown };
  } catch {
    return { refused: "the document is no JSON" };
  }
}

type ReadOptions = { fetch?: Fetcher; timeoutMs?: number };

export async function readSimpleIdentity(
  hostname: string,
  { fetch: fetcher = (request) => fetch(request), timeoutMs = 5000 }: ReadOptions = {},
): Promise<SimpleIdentity | Refused> {
  if (!v.safeParse(Host, hostname).success) return { refused: "that is no hostname" };
  const read = await documentAt(`https://${hostname}${SIMPLE_IDENTITY_PATH}`, fetcher, timeoutMs);
  if ("refused" in read) return read;
  const parsed = v.safeParse(SimpleIdentity, read.json);
  if (!parsed.success) return { refused: "the document is no identity of version 2" };
  if (parsed.output.hostnames[0] !== hostname)
    return { refused: `the document does not name ${hostname}` };
  if (parsed.output.mind !== (await simpleMindIdOf(hostname)))
    return { refused: `the document's mind is not the id of ${hostname}` };
  if (parsed.output.client_id !== mindClientIdOf({ controlPlaneHostname: hostname, identity: "simple" }))
    return { refused: "the document's client_id is not its own address" };
  return parsed.output;
}

export type MindAt = { mind: string; hostname: string; simple: boolean };

export async function mindAt(hostname: string, options: ReadOptions = {}): Promise<MindAt | Refused> {
  const simple = await readSimpleIdentity(hostname, options);
  if (!("refused" in simple)) return { mind: simple.mind, hostname, simple: true };
  const published = await publishedMindOf(hostname, options.fetch || ((request) => fetch(request)));
  if ("why" in published) return { refused: `${hostname} publishes no identity` };
  return { mind: published.expected, hostname, simple: false };
}

export async function mindOfClient(
  clientId: string,
  options: ReadOptions = {},
): Promise<{ mind: string; hostname: string; simple: boolean } | null> {
  if (!URL.canParse(clientId)) return null;
  const { hostname, href } = new URL(clientId);
  const simple = href === mindClientIdOf({ controlPlaneHostname: hostname, identity: "simple" });
  if (!simple && href !== mindClientIdOf({ controlPlaneHostname: hostname })) return null;
  const found = await mindAt(hostname, options);
  return "refused" in found || found.simple !== simple
    ? null
    : { mind: found.mind, hostname, simple };
}

export const meldSecretPathOf = (hostname: string) => `/secrets/meld.${hostname}`;

export const meldAuthorizationOf = (hostname: string) =>
  `Bearer ${placeholderOf(meldSecretPathOf(hostname), "accessToken")}`;

export function meldOAuthOptions({
  to,
  from,
  urls,
  next,
}: {
  to: string;
  from: OfMind;
  urls?: string[];
  next?: string;
}) {
  if (!v.safeParse(Host, to).success || to === from.controlPlaneHostname)
    throw new Error("a meld is with another mind, named by its control-plane hostname");
  const origin = `https://${to}`;
  return {
    path: meldSecretPathOf(to),
    options: {
      authorizationEndpoint: `${origin}/oauth2/auth`,
      tokenEndpoint: `${origin}/oauth2/token`,
      clientId: mindClientIdOf(from),
      clientAuth: "none" as const,
      scope: MELD_SCOPE,
      extra: { resource: `${origin}/api` },
      urls: urls?.length ? urls : [origin],
      straightToProvider: true,
      ...(next && { next }),
    },
  };
}
