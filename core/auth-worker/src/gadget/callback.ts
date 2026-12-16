import { AccountFacts } from "../account-facts.ts";
import { sessionOf } from "../cookies.ts";
import { type Env, issuerOf } from "../env.ts";
import { oauthHelpers } from "../oauth.ts";
import { VERIFICATION_PATH } from "./protocol.ts";
import { type GadgetRequest, gadgetStore } from "./store.ts";
import { seeOther } from "../util.ts";

export async function gadgetCallbackResponse(env: Env, request: Request) {
  const url = new URL(request.url);
  const facts = new AccountFacts();
  const store = gadgetStore(env.OAUTH_KV);
  const key = url.searchParams.get("state") || "";
  const gadget =
    url.searchParams.get("iss") === issuerOf(env) && /^[\w-]{43}$/.test(key)
      ? await store.byKey(key)
      : null;
  const outcome = (to: "approved" | "declined" | "failed") =>
    facts.on(
      seeOther(
        `${VERIFICATION_PATH}?${new URLSearchParams({ outcome: to, ...(gadget?.letIn && { kind: "let-in" }) })}`,
      ),
    );
  const code = url.searchParams.get("code");
  const codeGrant = code ? grantOfCode(code) : null;
  if (codeGrant && gadget?.grant?.grantId === codeGrant.grantId) return outcome("approved");
  const person = (await sessionOf(env, request))?.userId || null;
  const ownGrant = codeGrant && codeGrant.userId === person ? codeGrant : null;
  const refusal = callbackRefusal(gadget, person, !code || Boolean(ownGrant));
  if (!gadget || refusal) {
    if (ownGrant && gadget?.confirmedBy === person) await endGrant(env, ownGrant, facts);
    console.warn({ event: "code-login.callback-refused", reason: refusal });
    return outcome("failed");
  }
  // past the refusals, no code is the consent's refusal
  if (!code || !ownGrant) {
    const error = url.searchParams.get("error") || "access_denied";
    const description = url.searchParams.get("error_description") || "The person declined.";
    await store.put(key, { ...gadget, status: "ended", error, description });
    console.info({ event: "code-login.denied", clientId: gadget.clientId, error });
    return outcome(error === "access_denied" ? "declined" : "failed");
  }
  await store.put(key, { ...gadget, status: "approved", code, grant: ownGrant });
  console.info({ event: "code-login.approved", clientId: gadget.clientId });
  return outcome("approved");
}

function callbackRefusal(gadget: GadgetRequest | null, person: string | null, codeIsOwn: boolean) {
  if (!gadget) return "unknown";
  if (gadget.expiresAt <= Date.now()) return "expired";
  if (gadget.status !== "confirmed") return "not-confirmed";
  if (!person || gadget.confirmedBy !== person) return "other-session";
  if (!codeIsOwn) return "other-grant";
  return null;
}

// The library's codes are `<userId>:<grantId>:<secret>`.
function grantOfCode(code: string) {
  const [userId, grantId, secret] = code.split(":");
  return userId && grantId && secret ? { userId, grantId } : null;
}

export async function endGrant(
  env: Env,
  grant: { userId: string; grantId: string },
  facts: AccountFacts,
) {
  await oauthHelpers(env).revokeGrant(grant.grantId, grant.userId);
  facts.add(grant.userId, {
    type: "events.iterate.com/account/grant-ended",
    payload: { grantId: grant.grantId },
    idempotencyKey: `account/grant-ended/${grant.grantId}`,
  });
}
