import { publishedMindOf } from "iterate/mind-identity-log";
import { isMindControlPlaneHostname } from "iterate/signed";
import { z } from "zod";
import { AccountFacts } from "./account-facts.ts";
import {
  clearVouchIntentCookie,
  personSessionOf,
  vouchIntentCookie,
  vouchIntentOf,
} from "./cookies.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { isMemberSession } from "./members.ts";
import {
  APP_NAME_MAX,
  MIND_APP_PATH,
  MIND_RETURN_PATH,
  SIGN_IN_VOUCHED_TYPE,
  VOUCH_PATH,
} from "./mind-sign-in.ts";
import { errorPage, notMemberPage, page, text } from "./pages.ts";
import { signInHref } from "./sign-in.ts";
import { signedByStack } from "./stack-key.ts";
import { seeOther } from "./util.ts";

const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const OWN_FETCH_SITES = ["same-origin", "same-site", "none"];
const APP_CHECK_MS = 2_000;

export async function vouchResponse(env: Env, request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/sign-in/open" && request.method === "GET")
    return opened(env, request, url);
  if (url.pathname !== VOUCH_PATH) return null;
  if (request.method === "HEAD")
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  if (request.method === "GET")
    return asked(env, request, url.searchParams, `${url.pathname}${url.search}`, false);
  if (request.method !== "POST")
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  if (request.headers.get("origin") !== issuerOf(env))
    return errorPage("Send this from its own page.", 403);
  const form = await request.formData().catch(() => null);
  const fields = new URLSearchParams();
  for (const name of ["for", "app", "state", "nonce"])
    fields.set(name, String(form?.get(name) || ""));
  return asked(env, request, fields, `${VOUCH_PATH}?${fields}`, true);
}

async function opened(env: Env, request: Request, url: URL): Promise<Response> {
  const to = URL.parse(url.searchParams.get("to") || "");
  if (!to || to.protocol !== "https:" || to.port || to.username || to.password)
    return errorPage("This link names no app to open.", 400);
  const session = await personSessionOf(env, request);
  if (!session)
    return new Response(null, {
      status: 302,
      headers: {
        location: signInHref(`${url.pathname}${url.search}`),
        "cache-control": "no-store",
      },
    });
  const own = configOf(env);
  if (!(await isMemberSession(env, session)))
    return notMemberPage({ mind: own.controlPlaneHostname, email: session.email });
  if (!OWN_FETCH_SITES.includes(request.headers.get("sec-fetch-site") || ""))
    return errorPage(`Open this from ${own.controlPlaneHostname}'s own page.`, 403);
  return seeOther(
    to.href,
    new Headers({
      "set-cookie": await vouchIntentCookie(env, { app: to.host, user: session.userId }),
    }),
  );
}

async function asked(
  env: Env,
  request: Request,
  parameters: URLSearchParams,
  here: string,
  pressed: boolean,
): Promise<Response> {
  const ask = askOf(parameters);
  if (!ask) return errorPage("This link is incomplete. Start again from the app.", 400);
  const own = configOf(env);
  if (ask.for === own.controlPlaneHostname)
    return errorPage("A mind does not sign in to itself.", 400);
  const session = await personSessionOf(env, request);
  if (!session)
    return new Response(null, {
      status: 302,
      headers: { location: signInHref(here), "cache-control": "no-store" },
    });
  if (!(await isMemberSession(env, session)))
    return notMemberPage({ mind: own.controlPlaneHostname, email: session.email, here });
  // beside A's log: used only when `for` is the issuer that the log names
  const named = pressed ? null : appNamedBy(ask.for, ask.app);
  const published = await publishedMindOf(ask.for, (fetched) => fetch(fetched));
  // A's issuer: the first hostname of its log, where its control plane answers
  const issuer = "why" in published ? undefined : published.current.hostnames[0];
  if ("why" in published || published.expected === own.mindId || !issuer)
    return errorPage(
      `${ask.for} serves no other mind's identity, so this mind signs nothing for it.`,
      400,
    );
  const intent = await vouchIntentOf(env, request);
  const intended = intent?.app === ask.app && intent.user === session.userId;
  const melded =
    intended &&
    (await env.DB.prepare(`select 1 from mind_melds where mind = ?1 and append != '[]'`)
      .bind(published.expected)
      .first());
  if (!pressed && !melded)
    return confirmPage(
      own.controlPlaneHostname,
      issuer,
      ask,
      issuer === ask.for ? await named : null,
    );
  const envelope = await signedByStack(env, {
    mind: published.expected,
    path: "/",
    type: SIGN_IN_VOUCHED_TYPE,
    payload: {
      state: ask.state,
      nonce: ask.nonce,
      user: session.userId,
      member: true,
      to: `https://${issuer}`,
    },
    expiresInSeconds: 60,
  });
  console.info({ event: "auth.vouched", mind: published.expected, hostname: issuer });
  const facts = new AccountFacts();
  facts.add(session.userId, {
    type: "events.iterate.com/account/sign-in-vouched",
    payload: { mind: published.expected, hostname: issuer, at: Date.now() },
  });
  const posted = postPage(issuer, JSON.stringify(envelope));
  // the intent is spent: one use
  if (intent) posted.headers.append("set-cookie", clearVouchIntentCookie);
  return facts.on(posted);
}

type Ask = { for: string; app: string; state: string; nonce: string };

const AppNamed = z.object({ host: z.string(), name: z.string().min(1).max(APP_NAME_MAX) });
type AppNamed = z.infer<typeof AppNamed>;

async function appNamedBy(issuer: string, app: string): Promise<AppNamed | null> {
  const answer = await fetch(
    `https://${issuer}${MIND_APP_PATH}?${new URLSearchParams({ host: app })}`,
    { redirect: "manual", signal: AbortSignal.timeout(APP_CHECK_MS) },
  ).catch(() => null);
  if (!answer?.ok) {
    await answer?.body?.cancel();
    return null;
  }
  const parsed = AppNamed.safeParse(await answer.json().catch(() => null));
  return parsed.success && parsed.data.host === app ? parsed.data : null;
}

function askOf(parameters: URLSearchParams): Ask | null {
  const ask = {
    for: parameters.get("for") || "",
    app: parameters.get("app") || "",
    state: parameters.get("state") || "",
    nonce: parameters.get("nonce") || "",
  };
  if (!isMindControlPlaneHostname(ask.for) || !isMindControlPlaneHostname(ask.app)) return null;
  return TOKEN.test(ask.state) && TOKEN.test(ask.nonce) ? ask : null;
}

function confirmPage(mind: string, issuer: string, ask: Ask, app: AppNamed | null) {
  const to = app ? (app.name === app.host ? app.host : app.name) : issuer;
  const whom = app
    ? `<strong>${text(to)}</strong>${to === app.host ? "" : ` (${text(app.host)})`}, an app of ${text(issuer)},`
    : `<strong>${text(issuer)}</strong>`;
  return page({
    title: `Sign in to ${to}`,
    centered: true,
    body: `<h1>Sign in to ${text(to)}</h1>
      <p class="center">Sign in to ${whom} as a member of <strong>${text(mind)}</strong>.</p>
      <p class="muted center">It learns that you are a member of this mind. It does not learn your email address.</p>
      <form method="post" action="${VOUCH_PATH}" class="stack">
        <input type="hidden" name="for" value="${text(issuer)}">
        <input type="hidden" name="app" value="${text(issuer)}">
        <input type="hidden" name="state" value="${text(ask.state)}">
        <input type="hidden" name="nonce" value="${text(ask.nonce)}">
        <button type="submit">Continue</button>
      </form>`,
  });
}

function postPage(issuer: string, envelope: string) {
  return page({
    title: "Signing you in",
    centered: true,
    body: `<h1>Signing you in</h1>
      <form id="vouch" method="post" action="${text(`https://${issuer}${MIND_RETURN_PATH}`)}" class="stack">
        <input type="hidden" name="envelope" value="${text(envelope)}">
        <button type="submit">Continue to ${text(issuer)}</button>
      </form>`,
    script: `document.getElementById("vouch").submit();`,
  });
}
