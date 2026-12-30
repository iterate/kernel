import { withFacts } from "iterate/facts";
import { SECRET_PATH } from "iterate/secret-placeholder";
import type { SecretAnswer, SecretRefusal } from "iterate/workers";
import { admitted, callbackPage, escaped, plainPage, type PageCaller } from "./callback-page.ts";
import { cloudflareWriteWarning, hasCloudflareWrite } from "./cloudflare-consent.ts";
import { parseSecretOAuthState, stateOf } from "./secret-oauth.ts";
import {
  notStartedHere,
  startedHere,
  startLinkOf,
  type StartTarget,
  withStartCleared,
} from "./secret-oauth-start.ts";

export type OAuthRefusal = SecretRefusal & {
  authorizationOrigin?: string;
  outside?: string[];
};

type CompleteOAuth = (
  path: string,
  input: {
    code: string;
    nonce: string;
    by: PageCaller;
    cloudProof: string;
    programmatic?: boolean;
  },
) => Promise<SecretAnswer<{ next: string | null; scopes: string[] }> | OAuthRefusal>;
type RecordOAuthError = (
  path: string,
  input: { nonce: string; error: string; by: PageCaller },
) => Promise<SecretAnswer<{ status: "declined" | "failed"; next: string | null }>>;

export async function secretOAuthCallback(
  request: Request,
  completeOAuth: CompleteOAuth,
  targetOf: (path: string, nonce: string) => Promise<StartTarget | null>,
  recordOAuthError: RecordOAuthError,
): Promise<Response> {
  const url = new URL(request.url);
  let params = url.searchParams;
  let loopback: string | undefined;
  if (request.method === "POST") {
    if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
      return programmaticOAuthCallback(request, completeOAuth);
    if (request.headers.get("origin") !== url.origin) return notStartedHere(request);
    const form = new URLSearchParams(await request.text());
    const redirect = URL.parse(form.get("redirect") || "");
    if (!redirect || redirect.username || redirect.password || redirect.hash ||
        redirect.searchParams.getAll("state").length !== 1 ||
        redirect.searchParams.get("state") !== form.get("state"))
      return callbackPage(request, 400, "Paste the full redirect address from this sign-in.");
    params = redirect.searchParams;
    loopback = redirect.origin + redirect.pathname;
  }
  const state = parseSecretOAuthState(params.get("state"));
  if (!state || !SECRET_PATH.test(state.path))
    return callbackPage(
      request,
      400,
      "This link is not one the platform issued, or it has expired.",
    );
  const { start } = state;
  if (!start || !(await startedHere(request, start, state.path, state.nonce)))
    return notStartedHere(request);
  const target = await targetOf(state.path, state.nonce);
  if (target?.loopbackRedirectUri !== loopback)
    return callbackPage(request, 400, "The redirect address does not match this sign-in.");
  const admission = admitted(request, target?.anyoneWithLink === true);
  if (admission instanceof Response) return admission;
  const code = params.get("code");
  const providerError = params.get("error") || (!code && target?.temporary ? "missing_code" : null);
  if (providerError) {
    let ended: Awaited<ReturnType<RecordOAuthError>>;
    try {
      ended = await recordOAuthError(state.path, {
        nonce: state.nonce,
        error: providerError,
        by: admission.by,
      });
    } catch (error) {
      return callbackPage(request, 400, error instanceof Error ? error.message : String(error));
    }
    const { result, facts } = ended;
    if (result.status === "declined")
      return withFacts(
        await withStartCleared(
          result.next
            ? seeOther(result.next)
            : callbackPage(request, 200, "You declined. You can close this tab."),
          { start, path: state.path, nonce: state.nonce },
        ),
        facts,
      );
    if (target?.temporary)
      return withFacts(
        callbackPage(request, 400, "The provider could not connect this account. Request a new link."),
        facts,
      );
    const again = new URL(startLinkOf(url.origin, state.path, state.nonce));
    return withFacts(
      plainPage(
        request,
        400,
        `<p role="alert" data-type="error">${escaped(`The provider could not connect the account. It answered: ${providerError}`)}</p><p><a href="${escaped(again.pathname + again.search)}">Try again</a></p>`,
      ),
      facts,
    );
  }
  if (!code) return callbackPage(request, 400, "The provider sent no authorization code.");
  let answer: Awaited<ReturnType<CompleteOAuth>>;
  try {
    answer = await completeOAuth(state.path, {
      code,
      nonce: state.nonce,
      by: admission.by,
      cloudProof: params.get("cloud_proof") || "",
    });
  } catch (error) {
    return callbackPage(
      request,
      400,
      `Storing the tokens for ${state.path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if ("refused" in answer && hasCloudflareWrite(answer.authorizationOrigin, answer.outside)) {
    const again = new URL(startLinkOf(url.origin, state.path, state.nonce));
    return withFacts(cloudflareWriteWarning(request, again.pathname + again.search), answer.facts);
  }
  if ("refused" in answer)
    return withFacts(
      callbackPage(
        request,
        400,
        `Storing the tokens for ${state.path} failed: ${answer.refused.message}`,
      ),
      answer.facts,
    );
  const page = answer.result.next
    ? seeOther(answer.result.next)
    : callbackPage(
        request,
        200,
        `Done: the secret ${state.path} holds the tokens. You can close this tab.`,
      );
  return withFacts(
    await withStartCleared(page, { start, path: state.path, nonce: state.nonce }),
    answer.facts,
  );
}

// `next` was checked against the platform's and the mind's origins when the attempt began.
function seeOther(next: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location: next, "cache-control": "no-store" },
  });
}

async function programmaticOAuthCallback(request: Request, complete: CompleteOAuth): Promise<Response> {
  const input = await request.json<{ state?: string; code?: string }>().catch(() => null);
  const state = typeof input?.state === "string" && parseSecretOAuthState(input.state);
  if (!state || state.start !== undefined || !SECRET_PATH.test(state.path) ||
      input?.state !== stateOf(state) || typeof input.code !== "string" || !input.code)
    return Response.json({ ok: false }, { status: 400 });
  try {
    const answer = await complete(state.path, {
      nonce: state.nonce, code: input.code, by: null, cloudProof: "", programmatic: true,
    });
    const response = "refused" in answer
      ? Response.json({ ok: false }, { status: 403 })
      : Response.json({ ok: true, scopes: answer.result.scopes });
    return withFacts(response, answer.facts);
  } catch {
    return Response.json({ ok: false, error: "Invalid or changed OAuth attempt" }, { status: 400 });
  }
}
