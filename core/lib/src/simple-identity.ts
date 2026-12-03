// simple-identity.ts — A MIND'S IDENTITY WITH NO KEY (`iterate/simple-identity`). Jonas, 2 Dec
// 2026: "what if we didn't generate a keypair", "a mind should still publish in its .well-known
// who the owners are", "make sure to do a clean simplification as proposed". ./mind-identity.ts is
// the signed log that this stands in for on a mind whose config says `identity: "simple"`; a mind
// without that field keeps its log, and nothing here changes it.
//
// WHAT A SIMPLE MIND IS: the mind that answers at its control-plane hostname. Whoever holds the
// domain and its Cloudflare account holds the mind, which is already true of every sign-in page,
// passkey and token of the mind. So the proof of a mind is TLS, and nothing else:
//
//   GET https://<control-plane hostname>/.well-known/iterate   →   the document below
//
// THE DOCUMENT is one JSON object that nobody signs. A reader believes it because of where it
// read it (`readSimpleIdentity`: https alone, no redirect, and the document must name the
// hostname it was read from). It says three things:
//
//   mind       the mind's id: the SHA-256 of `iterate-mind:<control-plane hostname>`
//              (`simpleMindIdOf`). It names the mind in paths and events (`/minds/<id>`). A reader
//              computes it from the hostname and refuses a document that says another, so no
//              host can publish another mind's id. A simple mind that moves to another hostname is
//              another mind.
//   owners     who owns the mind, as hashes of their addresses (`ownerHashOf`) and as the
//              patterns `*@<domain>`. An owner who proved an address elsewhere is matched against
//              it (`listsOwner`); a scraper reads no address.
//   client_*   the document is also the mind's OAuth client metadata document
//              (draft-ietf-oauth-client-id-metadata-document): its `client_id` is its own
//              address. So "connect to that mind" and "sign in with that mind" are authorization
//              requests between two minds' OAuth servers, and nothing is registered first.
//
// A MIND WITH A SIGNED LOG is an OAuth client too: its log is too large to be a client document,
// so it answers its client metadata alone at `MIND_CLIENT_PATH`, and its id is what its log
// proves (`mindOfClient`). It is a client of the sign-in and of a meld. A meld's token names the
// hostname and the id that is the hostname's (`simpleMindIdOf`) for every mind, since a hostname
// alone must not name an id that a key proves.
//
// THE MELD (`MELD_SCOPE`): mind N holds a token of mind A's OAuth server, in N's vault, and a
// request with it is N's at A. N's vault is the OAuth client (`meldOAuthOptions`), so no code of
// N reads the token. WHO APPROVES AT A (core/auth-worker/src/authorize.ts): a member of A, on the
// consent page, or a person whom N itself just signed in at A as a member of N, with no page.
//
// SIGN IN WITH YOUR MIND (`MIND_SIGN_IN_SCOPE`): A is the client and N the server. A member of N
// allows it on N's consent page, A exchanges the code and asks N once who that was
// (`MIND_MEMBER_PATH`). No statement is signed.
//
// THE WAY BACK to a signed identity: `log` may later hold the address of a log of signed records
// (./mind-identity-log.ts) whose genesis names this id in `alsoKnownAs`. A reader that knows
// version 2 alone passes the field over.
import { z } from "zod";
import { publishedMindOf } from "./mind-identity-log.ts";
import { placeholderOf, SECRET_OAUTH_CALLBACK_PATH } from "./secret-placeholder.ts";

/** Where a mind publishes its identity: the path of ./mind-identity-log.ts `MIND_IDENTITY_PATH`. */
export const SIMPLE_IDENTITY_PATH = "/.well-known/iterate";
/** Where a mind with a signed log answers its OAuth client metadata. */
export const MIND_CLIENT_PATH = "/.well-known/iterate-client";
/** The scope of a meld: the token is for the client mind, not for the person who approved. */
export const MELD_SCOPE = "meld";
/** The scope of a sign-in with one's mind: the token answers `MIND_MEMBER_PATH` once, and nothing else. */
export const MIND_SIGN_IN_SCOPE = "mind-sign-in";
/** Where the mind that a person signs in to takes the code of the person's own mind. */
export const MIND_SIGN_IN_CALLBACK_PATH = "/sign-in/mind/callback";
/** Where a mind says whom a `MIND_SIGN_IN_SCOPE` token is: POST `{ token }` → `{ mind, user, member: true }`. */
export const MIND_MEMBER_PATH = "/sign-in/mind/member";
/** The document is small: a reader takes no more than this. */
export const SIMPLE_IDENTITY_MAX_BYTES = 16 * 1024;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Host = z.string().regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);

/** An owner as the document names one: the hash of an address, or a pattern `*@<domain>`. */
export const PublishedOwner = z.union([
  z.strictObject({ emailHash: Hex64 }),
  z.strictObject({ pattern: z.string().regex(/^\*@[a-z0-9.-]{4,253}$/) }),
]);
export type PublishedOwner = z.infer<typeof PublishedOwner>;

/** A MIND AS AN OAUTH CLIENT: what its client metadata document says. A mind is a public client:
 *  what proves it is that a code goes only to an address of its own hostname. */
const clientFields = {
  /** The address of the document itself. */
  client_id: z.url(),
  client_name: z.string().min(1).max(80),
  redirect_uris: z.array(z.url()).min(1).max(8),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  token_endpoint_auth_method: z.literal("none"),
};
export const MindClient = z.object(clientFields);
export type MindClient = z.infer<typeof MindClient>;

/** THE DOCUMENT. A field that a reader does not know is passed over, so a later version adds
 *  fields and an old reader goes on. */
export const SimpleIdentity = z.object({
  version: z.literal(2),
  mind: Hex64,
  /** Where the control plane answers: one hostname, whose hash is `mind`. */
  hostnames: z.array(Host).length(1),
  owners: z.array(PublishedOwner).min(1).max(64),
  /** The mind's OAuth server (RFC 8414 metadata is at `<issuer>/.well-known/oauth-authorization-server`). */
  issuer: z.url(),
  ...clientFields,
  /** THE WAY BACK: the address of a signed log whose genesis names this id. Not read yet. */
  log: z.url().optional(),
});
export type SimpleIdentity = z.infer<typeof SimpleIdentity>;

const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** THE ID OF THE SIMPLE MIND AT `hostname`, its control-plane hostname in lower case: in the
 *  spelling of a genesis hash, so every path, event and config field that holds a mind id holds
 *  this one unchanged. No key is made and no file is kept: whoever knows the hostname knows the
 *  id, and losing the computer that deployed loses nothing. */
export const simpleMindIdOf = (hostname: string) => sha256Hex(`iterate-mind:${hostname}`);

/** How the document names an owner's address: SHA-256 of `<mind id>:<address in lower case>`. The
 *  id is in it so that one address has a different hash at each mind. It hides an address from a
 *  reader who does not know it; a reader who guesses the address can check the guess. */
export const ownerHashOf = (mind: string, email: string) =>
  sha256Hex(`${mind}:${email.trim().toLowerCase()}`);

/** Whether the document names `email` as an owner: by its hash, or by a pattern of exactly its
 *  domain (the rule of ./mind-config.ts `isOwnerEmail`). */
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

/** What of a mind's config says which kind of identity it has (./mind-config.ts `MindConfig`). */
type OfMind = { controlPlaneHostname: string; identity?: "simple" };

/** THE OAUTH CLIENT ID OF A MIND: the address of the document that says its client metadata. A
 *  simple mind's is its one document; a mind with a signed log has a document for this alone. */
export const mindClientIdOf = (mind: OfMind) =>
  `https://${mind.controlPlaneHostname}${mind.identity === "simple" ? SIMPLE_IDENTITY_PATH : MIND_CLIENT_PATH}`;

/** A MIND'S OAUTH CLIENT METADATA. Its codes go to two addresses of its own alone: the vault's
 *  callback, which keeps a meld's token, and the sign-in's callback. */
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

/** THE DOCUMENT OF A SIMPLE MIND, from its config. Pure but for the hashes. */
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
/** How a document is fetched: the caller's own way out (a Worker's `fetch`, a context's `itx.fetch`). */
export type Fetcher = (request: Request) => Promise<Response>;

/** A small JSON document at `url`, or why not: https, no redirect followed, five seconds. */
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

/** ANOTHER SIMPLE MIND'S DOCUMENT, READ AT ITS HOSTNAME. The proof is where it was read: https,
 *  no redirect followed, five seconds, a small body, and the document must name that one hostname,
 *  the id that is the hostname's (`simpleMindIdOf`), and its own address as `client_id`. A
 *  document that fails any of these is no identity. */
export async function readSimpleIdentity(
  hostname: string,
  { fetch: fetcher = (request) => fetch(request), timeoutMs = 5000 }: ReadOptions = {},
): Promise<SimpleIdentity | Refused> {
  if (!Host.safeParse(hostname).success) return { refused: "that is no hostname" };
  const read = await documentAt(`https://${hostname}${SIMPLE_IDENTITY_PATH}`, fetcher, timeoutMs);
  if ("refused" in read) return read;
  const parsed = SimpleIdentity.safeParse(read.json);
  if (!parsed.success) return { refused: "the document is no identity of version 2" };
  if (parsed.data.hostnames[0] !== hostname)
    return { refused: `the document does not name ${hostname}` };
  if (parsed.data.mind !== (await simpleMindIdOf(hostname)))
    return { refused: `the document's mind is not the id of ${hostname}` };
  if (parsed.data.client_id !== mindClientIdOf({ controlPlaneHostname: hostname, identity: "simple" }))
    return { refused: "the document's client_id is not its own address" };
  return parsed.data;
}

/** A mind as a reader found it at a hostname: its id, and which kind of identity proved it. */
export type MindAt = { mind: string; hostname: string; simple: boolean };

/** WHICH MIND ANSWERS AT `hostname`: a simple mind, whose document names the hostname's own id,
 *  or a mind with a signed log, whose id the log proves (./mind-identity-log.ts
 *  `publishedMindOf`). */
export async function mindAt(hostname: string, options: ReadOptions = {}): Promise<MindAt | Refused> {
  const simple = await readSimpleIdentity(hostname, options);
  if (!("refused" in simple)) return { mind: simple.mind, hostname, simple: true };
  const published = await publishedMindOf(hostname, options.fetch || ((request) => fetch(request)));
  if ("why" in published) return { refused: `${hostname} publishes no identity` };
  return { mind: published.expected, hostname, simple: false };
}

/** WHICH MIND AN OAUTH CLIENT IS, at the authorization server: a client whose id is the address
 *  of a simple mind's document, read there and found whole, or the client document of a mind
 *  whose signed log, at the same hostname, proves its id. Null for any other client (an MCP
 *  client, an app), which is no mind: it gets no meld and no sign-in of a mind's member.
 *  `simple` says which kind: a mind with a signed log is proven by its key, and its hostname
 *  alone, where anyone who holds it can serve the log's public bytes again, gets no meld. */
export async function mindOfClient(
  clientId: string,
  options: ReadOptions = {},
): Promise<{ mind: string; hostname: string; simple: boolean } | null> {
  if (!URL.canParse(clientId)) return null;
  const { hostname, href } = new URL(clientId);
  const simple = href === mindClientIdOf({ controlPlaneHostname: hostname, identity: "simple" });
  if (!simple && href !== mindClientIdOf({ controlPlaneHostname: hostname })) return null;
  const found = await mindAt(hostname, options);
  // each kind has its own client id: a simple mind is no client by the other document
  return "refused" in found || found.simple !== simple
    ? null
    : { mind: found.mind, hostname, simple };
}

// ---------------------------------------------------------------------------------------------
// THE MELD AS OAUTH. Mind N wants to reach mind A. N's vault is the OAuth client, as it is of any
// provider (core/secrets-worker `beginOAuth`), with N's document as the client id:
//
//   const { path, options } = meldOAuthOptions({ to: "<A>", from: <N's config> });
//   const { authorizationUrl } = await itx.secrets.beginOAuth(path, options);
//
// A person opens `authorizationUrl`, which leads to A's authorization endpoint. A approves
// (core/auth-worker/src/authorize.ts) and sends the browser back to N's vault with a code. The
// vault exchanges it and keeps the tokens in the secret `/secrets/meld.<A>`, refreshing them as it
// does any grant. A request of N with that token is N's at A: A's boundary stamps it as the mind
// (`x-itx-mind`), exactly as it stamps a request that a mind with a key signed.

/** The secret of mind N that holds its meld with the mind at `hostname`. */
export const meldSecretPathOf = (hostname: string) => `/secrets/meld.${hostname}`;

/** The `authorization` header that N sends to the mind at `hostname`: a placeholder that N's vault
 *  fills on the way out, so no code of N holds the token. */
export const meldAuthorizationOf = (hostname: string) =>
  `Bearer ${placeholderOf(meldSecretPathOf(hostname), "accessToken")}`;

/** WHAT N'S VAULT IS TOLD to begin a meld with the mind at `to`: `itx.secrets.beginOAuth(path,
 *  options)`. `urls`: the origins that the token may be sent to, by default `to`'s own; a mind
 *  whose apps answer at other hostnames names them, with `to`'s own, where the token is exchanged. `next`: where the person lands after. */
export function meldOAuthOptions({
  to,
  from,
  urls,
  next,
}: {
  /** A's control-plane hostname. */
  to: string;
  /** N: this mind's own config. */
  from: OfMind;
  urls?: string[];
  next?: string;
}) {
  if (!Host.safeParse(to).success || to === from.controlPlaneHostname)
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
      // RFC 8707: the token is for A's API, which is where A's server says what a meld is
      extra: { resource: `${origin}/api` },
      urls: urls?.length ? urls : [origin],
      // the page before A's is N's own, and says nothing that A's does not
      straightToProvider: true,
      ...(next && { next }),
    },
  };
}
