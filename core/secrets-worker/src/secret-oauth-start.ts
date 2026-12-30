// RFC 9700 §4.7.1: the state is bound to the browser that opened the start page, by a cookie, so no
// link the mind writes skips the page and a start learned from one attempt completes no other.
import { cookieValueOf } from "iterate/lib";
import { SECRET_OAUTH_CALLBACK_PATH } from "iterate/secret-placeholder";
import { base64url } from "iterate/signed";
import { factsTable } from "iterate/standalone-page";
import { admitted, callbackPage, escaped, plainPage, useLines } from "./callback-page.ts";
import { parseSecretOAuthState, stateOf } from "./secret-oauth.ts";
import { secretsEqual, sha256Hex } from "./secrets.ts";

export const SECRET_OAUTH_START_PATH = "/secrets/oauth/start";

const startCookieNameOf = async (start: string, path: string, nonce: string) =>
  `__Host-itx-oauth-start-${(await sha256Hex(JSON.stringify([start, path, nonce]))).slice(0, 16)}`;
const cookieAttributes = "HttpOnly; Secure; SameSite=Lax; Path=/";

export function startLinkOf(platformOrigin: string, path: string, nonce: string): string {
  const url = new URL(SECRET_OAUTH_START_PATH, platformOrigin);
  url.searchParams.set("path", path);
  url.searchParams.set("nonce", nonce);
  return url.href;
}

// A link preview or a prefetch is no navigation, and wakes no attempt.
function isDocumentNavigation(request: Request): boolean {
  if (!["GET", "HEAD"].includes(request.method)) return false;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return false;
  const mode = request.headers.get("sec-fetch-mode");
  const destination = request.headers.get("sec-fetch-dest");
  if (!mode && !destination) return (request.headers.get("accept") ?? "").includes("text/html");
  return mode === "navigate" && destination === "document";
}

export type StartTarget = {
  authorizationUrl: string;
  urls: string[];
  use: Parameters<typeof useLines>[0];
  anyoneWithLink: boolean;
  straightToProvider?: true;
  loopbackRedirectUri?: string;
  temporary?: true;
  returnTo?: string;
  beginAt?: string;
};

export async function secretOAuthStart(
  request: Request,
  targetOf: (path: string, nonce: string) => Promise<StartTarget | null>,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.searchParams.get("path");
  const nonce = url.searchParams.get("nonce");
  if (!path || !nonce) return noLongerInFlight(request);
  if (!isDocumentNavigation(request))
    return callbackPage(request, 200, "Open this link in your browser to continue.");
  const target = await targetOf(path, nonce);
  if (!target) return noLongerInFlight(request);
  const admission = admitted(request, target.anyoneWithLink);
  if (admission instanceof Response) return admission;
  const given = url.searchParams.get("start");
  const began = !!given && (await startedHere(request, given, path, nonce));
  const start = began ? given : base64url(crypto.getRandomValues(new Uint8Array(16)));
  const bound = `${await startCookieNameOf(start, path, nonce)}=${start}; ${cookieAttributes}; Max-Age=3600`;
  const to = new URL(target.authorizationUrl);
  const state = parseSecretOAuthState(to.searchParams.get("state"));
  if (!state) return callbackPage(request, 400, "This link is not one the platform issued.");
  const own = stateOf({ ...state, start });
  to.searchParams.set(
    "state",
    target.returnTo ? `${base64url(new TextEncoder().encode(target.returnTo))}.${own}` : own,
  );
  const unusual = useLines(target.use, false);
  const confirmedElsewhere = !!target.beginAt || target.straightToProvider === true;
  if (target.loopbackRedirectUri || (!began && (!confirmedElsewhere || unusual))) {
    const action = target.loopbackRedirectUri
      ? `<p><a class="button" href="${escaped(to.href)}" target="_blank" rel="noreferrer">Sign in at ${escaped(to.host)}</a></p>
        <p>After approval, the new tab goes to <code>${escaped(target.loopbackRedirectUri)}</code>. It may say it cannot connect. Copy the full address from that tab and paste it here. Keep it out of chat.</p>
        <form method="post" action="${SECRET_OAUTH_CALLBACK_PATH}" autocomplete="off">
          <input type="hidden" name="state" value="${escaped(own)}">
          <label>Redirect address <input type="url" name="redirect" required spellcheck="false"></label>
          <button type="submit">Finish connecting</button>
        </form>`
      : null;
    url.searchParams.set("start", start);
    const page = plainPage(
      request,
      200,
      `<h1>Connect an account</h1>${factsTable([
        { label: "Secret", value: `<code>${escaped(path)}</code>` },
        {
          label: "Tokens sent only to",
          value: target.urls.map(escaped).join(", "),
          help: "You sign in to the account on the next page. The mind keeps the tokens that come back in its vault, as this secret.",
        },
      ])}${target.returnTo ? "<p>The app you approve is iterate's own. iterate Cloud adds the app's secret when the tokens are fetched, and keeps none of them.</p>" : ""}${useLines(target.use, target.anyoneWithLink)}${action ?? `<a class="button" href="${escaped(url.href)}">Continue</a>`}`,
      action ? { formAction: "'self'" } : {},
    );
    page.headers.append("set-cookie", bound);
    return page;
  }
  const begin = target.beginAt ? new URL(target.beginAt) : null;
  begin?.searchParams.set("to", to.href);
  const headers = new Headers({
    location: (begin || to).href,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  if (!began) headers.append("set-cookie", bound);
  return new Response(null, { status: 302, headers });
}

const noLongerInFlight = (request: Request) =>
  callbackPage(
    request,
    400,
    "This link is no longer in flight: a newer link replaced it, or it already finished. Ask for a new one.",
  );

export async function startedHere(
  request: Request,
  start: string,
  path: string,
  nonce: string,
): Promise<boolean> {
  const held = cookieValueOf(
    request.headers.get("cookie"),
    await startCookieNameOf(start, path, nonce),
  );
  if (!held) return false;
  return secretsEqual(held, start);
}

export const notStartedHere = (request: Request) =>
  callbackPage(
    request,
    403,
    "This sign-in was not started in this browser, or it already finished. Open the link you were given again, in this browser.",
  );

// Only on a completed or declined attempt: a failed one keeps the cookie, so a refreshed tab can retry.
export async function withStartCleared(
  response: Response,
  { start, path, nonce }: { start: string; path: string; nonce: string },
): Promise<Response> {
  const cleared = new Response(response.body, response);
  cleared.headers.append(
    "set-cookie",
    `${await startCookieNameOf(start, path, nonce)}=; ${cookieAttributes}; Max-Age=0`,
  );
  return cleared;
}
