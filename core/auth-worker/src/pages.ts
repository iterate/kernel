import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { PLAIN_PAGE_ICON_SRC, plainPageCssHash, standalonePage } from "iterate/standalone-page";
import { type AskingApp, appTile } from "./asking-app.ts";
import { clientTile, knownMarkOf, shownLogoOf } from "./client-mark.ts";
import type { MindMark } from "./mind-mark.ts";
import { PAGE_TAG_SCRIPT } from "./page-tag.ts";
import { text } from "./util.ts";

export { type Fact, factsTable } from "iterate/standalone-page";
export { text };

export const STATUS_SCRIPT = `
function statusSay(line, words) {
  line.textContent = words;
  line.classList.add("muted");
  line.setAttribute("role", "status");
}
function statusRefused(line, words) {
  line.textContent = words;
  line.classList.remove("muted");
  line.setAttribute("role", "alert");
  line.scrollIntoView({ block: "nearest" });
}
function statusFailed(line, error, fallback, unused = "No passkey was used. Press again when you are ready.") {
  if (error.name === "NotAllowedError") statusSay(line, unused);
  else statusRefused(line, error.message || fallback);
}
`;

export function page(
  input: {
    title: string;
    body: string;
    status?: number;
    script?: string;
    style?: string;
    wide?: boolean;
    asker?: string;
    mark?: string;
    centered?: boolean;
    imageOrigin?: string;
    mindMark?: MindMark | null;
    tag?: true;
  },
  headers = new Headers(),
): Response {
  const nonce = (input.script || input.style || input.tag) && crypto.randomUUID();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set(
    "content-security-policy",
    [
      // No form-action: browsers apply it to redirects, and Allow redirects to the client.
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      input.style
        ? `style-src ${plainPageCssHash} 'nonce-${nonce}'`
        : `style-src ${plainPageCssHash}`,
      // the tag's beacon goes to this origin's `/.page-events`, as a page's own script's calls do
      ...(input.script || input.tag ? [`script-src 'nonce-${nonce}'`, "connect-src 'self'"] : []),
      `img-src ${[PLAIN_PAGE_ICON_SRC, input.imageOrigin, input.mindMark?.origin].filter(Boolean).join(" ")}`,
    ].join("; "),
  );
  headers.set("x-frame-options", "DENY");
  // same-origin, not no-referrer: under no-referrer browsers send Origin: null on form POST.
  headers.set("referrer-policy", "same-origin");
  // the tag first, so that it sees what the page's own script throws
  const tag = input.tag ? `<script nonce="${nonce}">${PAGE_TAG_SCRIPT}</script>` : "";
  const script = input.script
    ? `<script nonce="${nonce}">${STATUS_SCRIPT}${input.script}</script>`
    : "";
  const body = `${input.body}${tag}${script}`;
  return new Response(
    standalonePage({
      title: input.title,
      head: input.style ? `<style nonce="${nonce}">${input.style}</style>` : "",
      body,
      wide: input.wide,
      asker: input.asker,
      mark: input.mark,
      mindMark: input.mindMark?.html,
      centered: input.centered,
    }),
    {
      status: input.status ?? 200,
      headers,
    },
  );
}

export function appSignIn(app: AskingApp, { heading }: { heading?: string } = {}) {
  const host = app.name === app.host ? "" : `<p class="muted center">${text(app.host)}</p>`;
  return {
    title: `Sign in to ${app.name}`,
    mark: app.icon ? appTile(app) : undefined,
    imageOrigin: app.icon ? app.origin : undefined,
    heading: heading ? `<h1>${text(heading)}</h1>` : `<h1>Sign in to ${text(app.name)}</h1>${host}`,
    about: app.members
      ? `<p class="muted" data-for-members>It works as you: it can read and change everything that you can.</p>`
      : "",
  };
}

export function signInPage(input: {
  mind: string;
  mindMark?: MindMark | null;
  next: string;
  app: AskingApp | null;
  offersEmail: boolean;
  offersGuest: boolean;
  offersMind?: boolean;
  asksAtOpen: boolean;
  noPasskeyYet: boolean;
  devMind: boolean;
}) {
  const { mind, next } = input;
  const forOwners = !input.app || input.app.members;
  const devMind = input.devMind && forOwners;
  const first = (input.noPasskeyYet || input.devMind) && forOwners;
  const passkey = passkeySignIn(next, {
    alone: !first,
    asksAtOpen: input.asksAtOpen && !first,
  });
  const asking = input.app ? appSignIn(input.app) : null;
  const way = (
    action: string,
    label: string,
  ) => `<form method="get" action="${action}" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <button type="submit" class="secondary">${label}</button>
      </form>`;
  const email =
    (input.offersEmail ? way("/sign-in/email", "Sign in with your email address") : "") +
    (input.offersGuest ? way("/sign-in/guest", "Come in as a guest") : "") +
    (input.offersMind ? way("/sign-in/mind", "Sign in with your mind") : "");
  const ownersWay = devMind
    ? `<p class="muted">A dev mind: an owner proves their email address with Cloudflare, and is signed in with no passkey.</p>
      <form method="get" action="/sign-in/access" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <button type="submit">Sign in with Cloudflare</button>
      </form>`
    : first
      ? `<p class="muted">Nobody has a passkey here yet. An owner proves their email address with Cloudflare, and then adds the first one.</p>
      <form method="get" action="/sign-in/access" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <button type="submit">Set up your first passkey</button>
      </form>`
      : "";
  const ownerProof =
    forOwners && !first
      ? `<p class="muted">An owner with no passkey yet: <a href="${text(`/sign-in/access?${new URLSearchParams({ next })}`)}">prove your email address with Cloudflare</a>, and then add one.</p>`
      : "";
  return page({
    title: asking?.title || `Sign in to ${mind}`,
    mark: asking?.mark,
    mindMark: input.mindMark,
    centered: true,
    imageOrigin: asking?.imageOrigin,
    body: `${asking?.heading || `<h1>Sign in to ${text(mind)}</h1>`}
      ${ownersWay}${passkey.body}
      ${email}${ownerProof}${asking?.about || ""}`,
    script: passkey.script,
  });
}

export function passkeySignIn(
  next: string,
  { alone, asksAtOpen }: { alone: boolean; asksAtOpen: boolean },
) {
  return {
    body: `${alone ? `<p class="muted">Use a passkey you added here.</p>` : `<p class="or">or</p>`}
      <form id="passkey" class="stack" data-next="${text(next)}">
        <button type="submit"${alone ? "" : ` class="secondary"`}>Sign in with a passkey</button>
        <p id="passkey-status" class="muted" role="status"></p>
      </form>`,
    script: `
const form = document.getElementById("passkey");
const status = document.getElementById("passkey-status");
const b64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const post = async (path, body) => {
  const answer = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const result = await answer.json();
  if (!answer.ok) throw new Error(result.error);
  return result;
};
// One ask at a time: a press ends the ask before it, whose refusal then says nothing.
let asking;
const signIn = async (pressed) => {
  asking?.abort();
  const ask = (asking = new AbortController());
  statusSay(status, "Waiting for your passkey…");
  try {
    const { statement, challenge } = await post("/sign-in/passkey/challenge", {});
    const assertion = await navigator.credentials.get({ signal: ask.signal, publicKey: {
      challenge: bytes(challenge),
      rpId: location.hostname,
      userVerification: "required",
    } });
    const { signature, authenticatorData, clientDataJSON } = assertion.response;
    const { next } = await post("/sign-in/passkey", {
      statement,
      credentialId: assertion.id,
      sig: b64(signature),
      authenticatorData: b64(authenticatorData),
      clientDataJSON: b64(clientDataJSON),
      next: form.dataset.next,
    });
    location.assign(next);
  } catch (error) {
    if (ask !== asking) return;
    // the page's own ask, closed by the person or refused by the browser, is no fault of theirs
    statusFailed(status, error, "The passkey did not sign you in.", pressed ? undefined : "");
  }
};
form.addEventListener("submit", (event) => {
  event.preventDefault();
  signIn(true);
});${asksAtOpen ? "\nsignIn(false);" : ""}`,
  };
}

export function errorPage(
  message: string,
  status = 403,
  headers?: Headers,
  links: { href: string; label: string }[] = [{ href: "/", label: "Start again" }],
) {
  const ways = links
    .map(({ href, label }) => `<a href="${text(href)}">${text(label)}</a>`)
    .join(" &middot; ");
  return page(
    {
      title: "You can't continue",
      status,
      tag: true,
      body: `<h1>You can't continue</h1><p>${text(message)}</p><p>${ways}</p>`,
    },
    headers,
  );
}

const NO_TAG_PATHS = [
  "/sign-in",
  "/oauth2",
  "/keys",
  "/members",
  "/minds",
  "/sign-out",
  "/statements",
];

export const takesNoTag = (pathname: string) =>
  NO_TAG_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));

export async function withoutTag(answer: Response): Promise<Response> {
  if (!answer.headers.get("content-type")?.startsWith("text/html") || !answer.body) return answer;
  const html = await answer.text();
  const end = html.indexOf(`${PAGE_TAG_SCRIPT}</script>`);
  const start = end < 0 ? -1 : html.lastIndexOf("<script nonce=", end);
  const headers = new Headers(answer.headers);
  let kept = html;
  if (start >= 0) {
    kept = html.slice(0, start) + html.slice(end + PAGE_TAG_SCRIPT.length + "</script>".length);
    const policy = headers.get("content-security-policy");
    if (policy && !kept.includes("<script"))
      headers.set(
        "content-security-policy",
        policy
          .split("; ")
          .filter((part) => !/^(script|connect)-src /.test(part))
          .join("; "),
      );
  }
  return new Response(kept, { status: answer.status, statusText: answer.statusText, headers });
}

export const SIGN_OUT_PATH = "/sign-out";

export function otherAccountForm(next: string, label = "Use another account") {
  return `<form method="post" action="${SIGN_OUT_PATH}" class="inline">
        <input type="hidden" name="next" value="${text(next)}">
        <button type="submit" class="link">${text(label)}</button>
      </form>`;
}

export const CHOICE_FIELD = "continue-as";

export function chooserPage(input: {
  mind: string;
  mindMark?: MindMark | null;
  email: string;
  here: string;
  app?: AskingApp | null;
  signedOutOf?: string;
  mindHostname?: string;
  headers?: Headers;
}) {
  const url = new URL(input.here, "https://issuer.invalid");
  // a GET form sends its fields as the query, so each parameter of the request is one
  const fields = [...url.searchParams]
    .map(([name, value]) => `<input type="hidden" name="${text(name)}" value="${text(value)}">`)
    .join("");
  const asking = input.app ? appSignIn(input.app) : null;
  return page(
    {
      title: asking?.title || `Sign in to ${input.mind}`,
      mark: asking?.mark,
      mindMark: input.mindMark,
      centered: true,
      imageOrigin: asking?.imageOrigin,
      body: `${asking?.heading || `<h1>Sign in to ${text(input.mind)}</h1>`}
      <p class="center">${
        input.signedOutOf
          ? `You are signed out of ${text(input.signedOutOf)}. You are still signed in to ${text(input.mind)} as`
          : "You are signed in as"
      } <strong>${text(input.email)}</strong>.</p>
      ${
        input.mindHostname
          ? `<p class="center">You just signed in with your mind, <strong>${text(input.mindHostname)}</strong>. Choose who you are here.</p>
      <form method="post" action="${text(url.pathname)}" class="stack">
        <input type="hidden" name="here" value="${text(input.here)}">
        <button type="submit" name="${CHOICE_FIELD}" value="mind">Continue as a member of ${text(input.mindHostname)}</button>
        <button type="submit" name="${CHOICE_FIELD}" value="person" class="secondary">Continue as ${text(input.email)}</button>
      </form>`
          : `<form method="get" action="${text(url.pathname)}" class="stack">
        ${fields}
        <button type="submit">Continue as ${text(input.email)}</button>
      </form>`
      }
      <div class="center">${otherAccountForm(input.here)}</div>${asking?.about || ""}`,
    },
    input.headers,
  );
}

export function notMemberPage(input: { mind: string; email: string; here?: string }) {
  return page({
    title: "You can't continue",
    status: 403,
    tag: true,
    body: `<h1>You can't continue</h1>
      <p><strong>${text(input.email)}</strong> is not a member of ${text(input.mind)}. Ask an owner to add you.</p>
      <div>${otherAccountForm(input.here || "/")}</div>`,
  });
}

export function consentPage(input: {
  details: ConsentDescription;
  handle: string;
  email: string;
  mind: string;
  mindMark?: MindMark | null;
  resource: string;
  host?: string;
  asksAsMind?: { hostname: string; for: "meld" | "sign-in" } | null;
  here: string;
  headers: Headers;
}) {
  const { details } = input;
  const client = { ...details, name: details.clientName };
  const name = text(details.clientName);
  const mind = text(input.mind);
  const origin = details.clientDomain
    ? `<p class="muted">${name} is published at ${text(details.clientDomain)}, and access goes to ${text(details.redirectHost)}.</p>`
    : `<p class="muted">This app registered itself, so its name is not verified. Access goes to ${text(details.redirectHost)}.</p>`;
  const loopback = details.redirectIsLoopback
    ? `<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started to sign in from it.</p>`
    : "";
  return page(
    {
      title: `Allow ${details.clientName}?`,
      asker: knownMarkOf(client) || shownLogoOf(details) ? clientTile(client) : undefined,
      mindMark: input.mindMark,
      centered: true,
      imageOrigin: shownLogoOf(details)?.origin,
      body: `${
        input.asksAsMind?.for === "meld"
          ? `<h1>Let the mind at ${text(input.asksAsMind.hostname)} in?</h1>
        <p>Its requests to ${mind} will then be known as that mind's. It does not act as you, and gets nothing of yours: what a mind may do here is decided by ${mind}'s own apps.</p>`
          : input.asksAsMind
            ? `<h1>Sign in to ${text(input.asksAsMind.hostname)} with this mind?</h1>
        <p>${text(input.asksAsMind.hostname)} learns that you are a member of ${mind}, and nothing else: no email address and no name. It gets no access to ${mind}.</p>`
            : input.host
          ? `<h1>${name} wants to use ${text(input.host)} as you</h1>
        <p>It learns that you are <strong>${text(input.email)}</strong>, and can do at ${text(input.host)} what you can do there. For a member of ${mind}, an app can go as far as running scripts that read and change everything in this mind.</p>`
          : `<h1>${name} wants to access ${mind}</h1>
        <p>It will act as <strong>${text(input.email)}</strong> through ${text(input.resource)}, and can read and change everything in this mind.</p>`
      }
        ${input.asksAsMind ? "" : origin}
        ${loopback}
        <form method="post" class="actions">
          <input type="hidden" name="handle" value="${text(input.handle)}">
          <button type="submit" name="decision" value="deny" class="secondary">Deny</button>
          <button type="submit" name="decision" value="allow">Allow</button>
        </form>
        <div class="muted">Signed in as ${text(input.email)}. Not you? ${otherAccountForm(input.here)}</div>`,
    },
    input.headers,
  );
}
