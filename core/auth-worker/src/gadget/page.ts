import { gadgetPhotos, type GadgetPhoto } from "./catalog.ts";
import { jsonEqual } from "iterate/lib";
import { mindMcpUrlOf, mindProvideConnectResourceOf } from "iterate/mind-api";
import { AccountFacts } from "../account-facts.ts";
import { type Session, sessionOf } from "../cookies.ts";
import { confirmsWithoutPasskey } from "../dev-mind.ts";
import { configOf, type Env, issuerOf } from "../env.ts";
import { isMember } from "../members.ts";
import { clientTile } from "../client-mark.ts";
import { errorPage, factsTable, notMemberPage, otherAccountForm, page, text } from "../pages.ts";
import { signedChangeBy, signerOf, signScript } from "../signed-change.ts";
import { mindMarkOf } from "../mind-mark.ts";
import { signInHref } from "../sign-in.ts";
import { CALLBACK_PATH, normalizeUserCode, VERIFICATION_PATH } from "./protocol.ts";
import { type GadgetRequest, gadgetStore } from "./store.ts";
import { seeOther } from "../util.ts";

const OUTCOMES = {
  approved: "The gadget is signed in. You can close this page.",
  declined: "You declined. The gadget is not signed in.",
  failed: "This sign-in did not finish. Start it again on the gadget.",
} as const;
const USED = {
  gadget: "This code was used: the gadget is signed in. You can close this page.",
  letIn: "This code was used: it is let in. You can close this page.",
} as const;
const LET_IN_OUTCOMES = {
  approved: "You let it in, for the time it asked. You can close this page.",
  declined: "You declined. It is not let in.",
  failed: "This did not finish. It is not let in, and it must ask again.",
} as const;

export const GADGET_CONFIRMED = "events.iterate.com/account/device-confirmed";

export const pressPayloadOf = (userCode: string, gadget: GadgetRequest) => ({
  userCode,
  clientId: gadget.clientId,
  clientName: gadget.clientName,
  ...(gadget.model && { model: gadget.model }),
  ...(gadget.logoUri && { logoUri: gadget.logoUri }),
  resource: gadget.resource,
  ...(gadget.letIn && { letIn: { seconds: gadget.letIn.seconds, reason: gadget.letIn.reason } }),
});

export async function gadgetPageResponse(env: Env, request: Request) {
  const url = new URL(request.url);
  const outcome = url.searchParams.get("outcome");
  if (request.method === "GET" && outcome && outcome in OUTCOMES) {
    const letIn = url.searchParams.get("kind") === "let-in";
    const title = letIn ? "Let in" : "Gadget sign-in";
    const words = (letIn ? LET_IN_OUTCOMES : OUTCOMES)[outcome as keyof typeof OUTCOMES];
    return page({ title, body: `<h1>${title}</h1><p>${text(words)}</p>` });
  }
  if (request.method === "POST" && request.headers.get("origin") !== issuerOf(env))
    return errorPage("Confirm this gadget from its own page.", 403);
  const form = request.method === "POST" ? await request.formData().catch(() => null) : null;
  const typed = String(form?.get("user_code") ?? url.searchParams.get("user_code") ?? "");
  const session = await sessionOf(env, request);
  const here = typed
    ? `${VERIFICATION_PATH}?${new URLSearchParams({ user_code: typed })}`
    : VERIFICATION_PATH;
  if (!session) return seeOther(signInHref(here));
  const mind = configOf(env).controlPlaneHostname;
  if (!(await isMember(env, session.email))) return notMemberPage({ mind, email: session.email });
  if (!typed) return enter(mind);
  const userCode = normalizeUserCode(typed);
  if (!userCode) return enter(mind, typed, "A code is eight letters, like WDJB-MJHT.");
  const store = gadgetStore(env.OAUTH_KV);
  const found = await store.byUserCode(userCode);
  const gadget = found?.request;
  if (gadget?.status === "approved" || gadget?.status === "redeemed") {
    const title = gadget.letIn ? "Let in" : "Gadget sign-in";
    const words = gadget.letIn ? USED.letIn : USED.gadget;
    return page({ title, body: `<h1>${title}</h1><p>${text(words)}</p>` });
  }
  const waits =
    gadget &&
    gadget.expiresAt > Date.now() &&
    (gadget.status === "pending" ||
      (gadget.status === "confirmed" && gadget.confirmedBy === session.userId));
  if (!found || !waits)
    return enter(mind, userCode, "No gadget is waiting for this code. It may have expired.");
  const keyless = await confirmsWithoutPasskey(env);
  if (request.method === "GET") return await confirm(env, userCode, gadget, session.email, keyless);

  if (form?.get("action") === "decline") {
    await store.put(found.key, {
      ...gadget,
      status: "ended",
      error: "access_denied",
      description: "The person declined this sign-in.",
    });
    console.info({ event: "code-login.denied", clientId: gadget.clientId });
    return seeOther(`${VERIFICATION_PATH}?outcome=declined${gadget.letIn ? "&kind=let-in" : ""}`);
  }
  // The session alone, or a page that posts this form for the member, continues nothing: but on a
  // dev mind that never had a passkey, where the session is all there is (../dev-mind.ts).
  const proof = keyless
    ? ({ devMind: true } as const)
    : await pressOf(env, form, userCode, gadget, session);
  if ("refused" in proof)
    return await confirm(
      env,
      userCode,
      gadget,
      session.email,
      keyless,
      `The gadget is not signed in: ${proof.refused}`,
    );
  const facts = new AccountFacts();
  facts.add(session.userId, {
    type: GADGET_CONFIRMED,
    payload: { ...pressPayloadOf(userCode, gadget), ...proof },
    idempotencyKey: `account/device-confirmed/${found.key}`,
  });
  await store.put(found.key, { ...gadget, status: "confirmed", confirmedBy: session.userId });
  console.info({ event: "code-login.confirmed", clientId: gadget.clientId });
  // `state` and the PKCE challenge are both the store's key (./start.ts)
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: gadget.clientId,
    redirect_uri: `${issuerOf(env)}${CALLBACK_PATH}`,
    scope: "iterate",
    state: found.key,
    code_challenge: found.key,
    code_challenge_method: "S256",
    resource: gadget.resource,
  });
  return facts.on(seeOther(`/oauth2/auth?${authorize}`));
}

/** The member's passkey's press of this very request, as the fact records it. */
async function pressOf(
  env: Env,
  form: FormData | null,
  userCode: string,
  gadget: GadgetRequest,
  session: Session,
) {
  const press = await signedChangeBy(env, form?.get("signed"), GADGET_CONFIRMED, session.email);
  if ("refused" in press)
    return { refused: `${press.refused}. To continue takes a press of your passkey.` };
  if (!jsonEqual(press.payload, pressPayloadOf(userCode, gadget)))
    return { refused: "the signed statement is for another request." };
  return signerOf(press);
}

function enter(mind: string, typed = "", error?: string) {
  return page({
    title: `Sign in a gadget to ${mind}`,
    status: error ? 400 : 200,
    body: `<h1>Sign in a gadget to ${text(mind)}</h1>
      <p class="muted">Enter the code the gadget shows.</p>
      ${error ? `<p role="alert">${text(error)}</p>` : ""}
      <form method="get" class="stack">
        <label>Code <input name="user_code" value="${text(typed)}" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
        <button type="submit">Next</button>
      </form>`,
  });
}

export const gadgetTile = (name: string, gadgetPhoto?: GadgetPhoto) =>
  clientTile({ name, redirectUri: "", redirectHost: "", gadgetPhoto });

async function confirm(
  env: Env,
  userCode: string,
  gadget: GadgetRequest,
  email: string,
  keyless: boolean,
  error?: string,
) {
  const mind = configOf(env).controlPlaneHostname;
  const where = [gadget.requestedFrom.city, gadget.requestedFrom.country]
    .filter(Boolean)
    .join(", ");
  const ago = Math.max(0, Math.round((Date.now() - gadget.createdAt) / 1000));
  // Decline precedes Continue so an unsigned form POST without JS cannot confirm.
  const form = `${error ? `<p role="alert">${text(error)}</p>` : ""}
      <form method="post" class="actions" data-press="${text(JSON.stringify(pressPayloadOf(userCode, gadget)))}">
        <input type="hidden" name="user_code" value="${text(userCode)}">
        <button type="submit" name="action" value="decline" class="secondary">Decline</button>
        ${
          keyless
            ? `<button type="submit" name="action" value="confirm">Continue</button>`
            : `<button type="submit" data-continue>Continue with passkey</button>
        <input type="hidden" name="action" value="" data-action><input type="hidden" name="signed" value="">`
        }
      </form>
      <p id="status" class="muted" role="status">${keyless ? "A dev mind: nobody here has a passkey, so your session confirms this." : "Your passkey signs this request."}</p>
      <div class="muted">Signed in as ${text(email)}. Not you? ${otherAccountForm(`${VERIFICATION_PATH}?${new URLSearchParams({ user_code: userCode })}`)}</div>`;
  const [mindMark, photo] = await Promise.all([
    mindMarkOf(env),
    gadget.letIn ? undefined : gadgetPhotos(env)({
      name: gadget.clientName, gadget: true, model: gadget.model, logoUri: gadget.logoUri,
    }),
  ]);
  const shown = {
    mindMark,
    imageOrigin: photo?.origin,
    status: error ? 403 : 200,
    script: keyless ? undefined : `${signScript(mind)}${PRESS_SCRIPT}`,
  };
  const note = (words: string) => `<span class="note">${text(words)}</span>`;
  const reach = {
    label: "It gets",
    value: `everything in this mind, as <strong>${text(email)}</strong>${note("It can read and change all of it.")}`,
  };
  if (gadget.letIn) {
    const { signer } = gadget.letIn;
    const name = signer ? signer.label : gadget.clientName;
    const proof = signer
      ? `It proved who it is with the key this mind trusts for ${signer.actor} (${signer.key.slice(0, 8)}).`
      : "The name is its own claim: nothing proves who asks. Continue only if you know where this request comes from.";
    return page({
      ...shown,
      title: `Let ${name} in?`,
      asker: gadgetTile(name),
      body: `<h1>Let ${text(name)} in?</h1>
      ${factsTable([
        { label: "Who asks", value: `<strong>${text(name)}</strong>${note(proof)}` },
        {
          label: "Its reason",
          value: `<blockquote>${text(gadget.letIn.reason)}</blockquote>`,
          help: "The asker wrote this. Nobody checked it.",
        },
        { label: "Mind", value: text(mind) },
        reach,
        {
          label: "For",
          value: `${text(durationInWords(gadget.letIn.seconds))} from your approval${note("It cannot renew this.")}`,
        },
        {
          label: "Code",
          value: `<strong>${text(userCode)}</strong>${note("Continue only if you expected this request.")}`,
        },
      ])}
      ${form}`,
    });
  }
  return page({
    ...shown,
    title: `Sign in ${gadget.clientName}?`,
    asker: gadgetTile(gadget.clientName, photo),
    body: `<h1>Sign in a gadget to ${text(mind)}?</h1>
      ${factsTable([
        {
          label: "Gadget",
          value: `<strong>${text(gadget.clientName)}</strong>${note("The name is the gadget's own claim.")}`,
        },
        {
          label: "Asked",
          value: text(`${ago} seconds ago${where ? `, from ${where}` : ""}`),
          help: "The place is where the request came from, by its network address.",
        },
        { label: "It wants", value: text(resourceInWords(env, gadget.resource)) },
        reach,
        {
          label: "Code",
          value: `<strong>${text(userCode)}</strong>${note("Continue only if you started this sign-in yourself and the gadget shows this code.")}`,
        },
      ])}
      ${form}`,
  });
}

const PRESS_SCRIPT = `
const form = document.querySelector("form[data-press]");
const status = document.getElementById("status");
form.addEventListener("submit", async (event) => {
  if (!event.submitter?.hasAttribute("data-continue") || form.signed.value) return;
  event.preventDefault();
  try {
    statusSay(status, "Waiting for your passkey…");
    form.signed.value = JSON.stringify(await signedStatement({ type: "${GADGET_CONFIRMED}", payload: JSON.parse(form.dataset.press) }));
    // by its mark, not by its name: the Decline button has the same name
    form.querySelector("[data-action]").value = "confirm";
    form.submit();
  } catch (error) {
    statusFailed(status, error, "The gadget is not signed in.");
  }
});`;

function durationInWords(seconds: number) {
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}

function resourceInWords(env: Env, resource: string) {
  const config = configOf(env);
  if (resource === mindMcpUrlOf(config.controlPlaneHostname)) return "the mind's MCP server";
  if (resource === mindProvideConnectResourceOf(config.controlPlaneHostname))
    return "to run the mind from that computer";
  return "the mind's API";
}
