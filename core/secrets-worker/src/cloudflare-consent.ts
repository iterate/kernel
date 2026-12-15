import { SECRET_OAUTH_CALLBACK_PATH } from "iterate/secret-placeholder";
import { escaped, plainPage } from "./callback-page.ts";
import type { NormalizedSecretOAuthOptions } from "./secret-oauth.ts";

// The app identifies the intended account by the site it hosts. The vault verifies
// the account after Cloudflare returns the grant.
export function cloudflareSiteOf(options: NormalizedSecretOAuthOptions) {
  const provider = "https://mcp.cloudflare.com";
  if (
    options.authorizationEndpoint === provider + "/authorize" &&
    options.urls.length === 1 &&
    options.urls[0] === provider &&
    options.grantedWithin
  )
    return options.expectAccount;
}

// Only this confirmation page receives these styles.
const style = `
main { max-width: 29rem; gap: 1.125rem; }
h1 { font-size: 1.625rem; line-height: 1.2; letter-spacing: -0.035em; }
#account-warning {
  display: flex;
  gap: 0.75rem;
  font-size: 1.0625rem;
  line-height: 1.5;
  text-wrap: pretty;
}
#account-warning svg { flex: none; color: #bd3b36; margin-top: 0.15em; }
.actions { gap: 0.625rem; margin-top: 0.375rem; }
.actions a.button, .actions button { min-height: 2.75rem; font-weight: 600; }
.actions a.button { flex: 1 1 auto; text-align: center; }
@media (max-width: 40rem) {
  main { margin-inline: auto; padding: 2rem min(1.25rem, 5vw); }
}`;

export function cloudflareConsent(
  request: Request,
  site: string,
  details: string,
  continueUrl: string,
  state: string,
) {
  return plainPage(
    request,
    200,
    `<h1>Connect Cloudflare?</h1>
    <p id="account-warning">
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01"/>
      </svg>
      <span>Anyone who can get this mind to act could read data for <strong>${escaped(site)}</strong> and other sites on the same account.</span>
    </p>
    ${details}
    <form class="actions" method="get" action="${SECRET_OAUTH_CALLBACK_PATH}">
      <input type="hidden" name="state" value="${escaped(state)}">
      <input type="hidden" name="error" value="access_denied">
      <a class="button" aria-describedby="account-warning" href="${escaped(continueUrl)}">Continue to Cloudflare</a>
      <button type="submit" class="secondary">Cancel</button>
    </form>`,
    { title: "Connect Cloudflare", formAction: "'self'", style },
  );
}
