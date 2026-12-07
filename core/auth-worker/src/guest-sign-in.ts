import { sameOriginPath } from "iterate/lib";
import { DISPLAY_NAME_MAX_CHARACTERS, displayNameOf } from "iterate/principal";
import { AccountFacts } from "./account-facts.ts";
import { type AskingApp, askingAppOf } from "./asking-app.ts";
import {
  clearGuestFormCookie,
  clearMindCookie,
  GUEST_KEY_PREFIX,
  guestCookie,
  guestFormCookie,
  guestFormOf,
  guestOf,
  personSessionOf,
} from "./cookies.ts";
import { admissionWindowOf, admitted } from "./device/limits.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { appSignIn, errorPage, otherAccountForm, page, text } from "./pages.ts";
import { userOf } from "./users.ts";
import { seeOther } from "./util.ts";

const GUEST_SIGN_IN_PATH = "/sign-in/guest";

// the form posts to its own address, so that a page of the issuer's for a failed POST leads back
const guestFormPath = (next: string) => `${GUEST_SIGN_IN_PATH}?${new URLSearchParams({ next })}`;

export const guestFormHref = (env: Env, next: string) => `${issuerOf(env)}${guestFormPath(next)}`;

export const GUESTS_PER_TEN_MINUTES = 120;
export const GUEST_SESSIONS_PER_TEN_MINUTES = 600;

const FORM_MAX_BYTES = 8192;

export async function guestSignInResponse(env: Env, request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== GUEST_SIGN_IN_PATH) return null;
  if (request.method === "GET" || request.method === "HEAD") return form(env, request, url);
  if (request.method === "POST") return made(env, request);
  return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
}

async function guestAppOf(env: Env, next: string): Promise<AskingApp | null> {
  const app = await askingAppOf(env, next);
  return app?.signIn.includes("guest") ? app : null;
}

async function form(env: Env, request: Request, url: URL): Promise<Response> {
  const next = sameOriginPath(url.searchParams.get("next") || "/", issuerOf(env));
  const app = await guestAppOf(env, next);
  if (!app) return new Response("Not found", { status: 404 });
  const held = await heldBefore(env, request, app, next);
  if (held) return held;
  const shown = await guestFormOf(env, request);
  const state = shown?.next === next ? shown.state : crypto.randomUUID();
  const headers = new Headers({ "set-cookie": await guestFormCookie(env, { next, state }) });
  return formPage(app, { next, state }, headers);
}

async function made(env: Env, request: Request): Promise<Response> {
  if (request.headers.get("origin") !== issuerOf(env))
    return errorPage("Send this from its own page.", 403);
  if (Number(request.headers.get("content-length")) > FORM_MAX_BYTES)
    return errorPage("This form is too long.", 413);
  const shown = await guestFormOf(env, request);
  const sent = await request.formData().catch(() => null);
  if (!shown || sent?.get("state") !== shown.state) return tooOld(env, request, shown, sent);
  const app = await guestAppOf(env, shown.next);
  if (!app) return new Response("Not found", { status: 404 });
  const held = await heldBefore(env, request, app, shown.next);
  if (held) return held;
  const name = displayNameOf(String(sent.get("name") || ""));
  if (!name) return formPage(app, shown, new Headers(), { error: "Type a name." });
  if (!(await admitted(env, "guest", request, GUESTS_PER_TEN_MINUTES)))
    return guestRefusal("rate", app.host);
  // A new person at each form: the subject is this guest's alone, and its key reaches no address.
  const user = await userOf(
    env.DB,
    `${GUEST_KEY_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`,
  );
  console.info({ event: "auth.signed-in", method: "guest", userId: user.id });
  const facts = new AccountFacts();
  facts.add(user.id, {
    type: "events.iterate.com/account/guest-signed-in",
    payload: { userId: user.id, name, app: app.host, at: Date.now() },
    idempotencyKey: `account/guest-signed-in/${user.id}`,
  });
  const headers = new Headers();
  headers.append("set-cookie", await guestCookie(env, { id: user.id, key: user.email, name }));
  headers.append("set-cookie", clearGuestFormCookie);
  // one way at a time: a mind's session in this browser ends, so authorize takes this guest
  headers.append("set-cookie", clearMindCookie);
  return facts.on(seeOther(shown.next, headers));
}

async function tooOld(
  env: Env,
  request: Request,
  shown: { next: string; state: string } | null,
  sent: FormData | null,
): Promise<Response> {
  const cleared = () => unlisted(new Headers({ "set-cookie": clearGuestFormCookie }));
  const field = (name: string) => {
    const value = sent?.get(name);
    return typeof value === "string" ? value : "";
  };
  const next = sameOriginPath(field("next") || shown?.next || "/", issuerOf(env));
  const app = await guestAppOf(env, next);
  if (!app)
    return errorPage(
      "This form is too old. Open the link you came by again: the invitation, or the page that sent you here.",
      400,
      cleared(),
      [],
    );
  const held = await heldBefore(env, request, app, next);
  if (held) return held;
  if (field("again"))
    return errorPage(
      `Your browser did not keep this form. Allow cookies for ${new URL(issuerOf(env)).host}, then try again.`,
      400,
      cleared(),
      [{ href: guestFormHref(env, next), label: "Try again" }],
    );
  const state = shown?.next === next ? shown.state : crypto.randomUUID();
  const headers = new Headers({ "set-cookie": await guestFormCookie(env, { next, state }) });
  return formPage(app, { next, state }, headers, {
    error: "This page was open too long. Press Continue once more.",
    name: field("name").slice(0, DISPLAY_NAME_MAX_CHARACTERS),
    again: true,
  });
}

async function heldBefore(
  env: Env,
  request: Request,
  app: AskingApp,
  next: string,
): Promise<Response | null> {
  const signedIn = await personSessionOf(env, request);
  if (signedIn)
    return page(
      {
        ...appPage(app),
        status: 403,
        body: `<h1>You are signed in</h1>
      <p class="center">You are signed in to ${text(configOf(env).controlPlaneHostname)} as <strong>${text(signedIn.email)}</strong>. ${text(app.name)} takes a guest here, and takes no sign-in of yours.</p>
      <div class="center">${otherAccountForm(next, "Sign out, and come in as a guest")}</div>`,
      },
      unlisted(),
    );
  const guest = await guestOf(env, request);
  if (guest?.blocked) return guestRefusal("blocked", app.host, guest.userId);
  if (guest) return seeOther(next);
  return null;
}

export function guestRefusal(
  reason: "rate" | "session-rate" | "blocked",
  app: string,
  userId?: string,
): Response {
  const refused =
    reason === "blocked"
      ? errorPage("You cannot come in here as a guest.", 403, unlisted(), [])
      : errorPage(
          "Too many guests came here just now. Try again in ten minutes.",
          429,
          unlisted(new Headers({ "retry-after": "600" })),
          [],
        );
  return guestRefusalFacts(reason, app, userId).on(refused);
}

export function guestRefusalFacts(
  reason: "rate" | "session-rate" | "blocked",
  app: string,
  userId?: string,
): AccountFacts {
  const at = Date.now();
  console.info({ event: "auth.sign-in-refused", method: "guest", reason });
  const facts = new AccountFacts();
  const fact = {
    type: "events.iterate.com/account/guest-refused",
    payload: { reason, app, at },
    idempotencyKey: `account/guest-refused/${reason}/${userId || "stack"}/${admissionWindowOf(at)}`,
  } as const;
  if (userId) facts.add(userId, fact);
  else facts.addToMind(fact);
  return facts;
}

function formPage(
  app: AskingApp,
  { next, state }: { next: string; state: string },
  headers: Headers,
  { error, name = "", again = false }: { error?: string; name?: string; again?: boolean } = {},
): Response {
  return page(
    {
      ...appPage(app),
      status: error ? 400 : 200,
      body: `<h1>${text(`Join ${app.name}`)}</h1>
      <p class="center muted">You come in as a guest. The others here see the name you type.</p>
      ${error ? `<p class="center" role="alert"><strong>${text(error)}</strong></p>` : ""}
      <form method="post" action="${text(guestFormPath(next))}" class="stack">
        <input type="hidden" name="state" value="${text(state)}">
        <input type="hidden" name="next" value="${text(next)}">${
          again
            ? `
        <input type="hidden" name="again" value="1">`
            : ""
        }
        <label>Your name <input type="text" name="name" value="${text(name)}" maxlength="${DISPLAY_NAME_MAX_CHARACTERS}" autocomplete="name" autofocus required></label>
        <button type="submit">Continue</button>
      </form>`,
    },
    unlisted(headers),
  );
}

function appPage(app: AskingApp) {
  const { title, mark, imageOrigin } = appSignIn(app);
  return { title, mark, imageOrigin, centered: true };
}

function unlisted(headers = new Headers()) {
  headers.set("x-robots-tag", "noindex, nofollow");
  return headers;
}
