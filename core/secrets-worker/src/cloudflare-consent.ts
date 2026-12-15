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
main { max-width: 39rem; font-size: 1rem; }
h1 { font-size: clamp(1.5rem, 4vw, 1.875rem); line-height: 1.15; text-wrap: balance; }
.warning {
  padding: min(1.75rem, 5vw);
  background: #c71625;
  color: #fff;
  border-radius: var(--radius);
}
.warning h2 {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  font-size: 0.875rem;
  font-weight: 750;
  letter-spacing: 0.065em;
  text-transform: uppercase;
}
.warning svg { flex: none; }
.warning h2 + p {
  font-size: clamp(1.625rem, 5vw, 2.25rem);
  font-weight: 750;
  line-height: 1.14;
  letter-spacing: -0.025em;
  text-wrap: balance;
  hyphens: auto;
}
.warning p { margin-top: 1rem; }
.actions { gap: 0.75rem; }
.actions a.button, .actions button { min-height: 3rem; font-size: 1rem; font-weight: 600; }
.actions a.button { flex: 2 1 auto; text-align: center; }
@media (max-width: 40rem) {
  main { padding: min(1.25rem, 5vw); gap: 1rem; }
}
@media (max-width: 24rem) {
  .actions a.button { flex-basis: 100%; }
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
    `<h1>Let this mind access Cloudflare?</h1>
    <section class="warning" aria-labelledby="account-warning">
      <h2 id="account-warning">
        <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01"/>
        </svg>
        Account-wide access
      </h2>
      <p>Anyone who can get this mind to act could read all the data covered by the permissions you grant.</p>
      <p>That can include DNS records and logs for other sites in the account that hosts <strong>${escaped(site)}</strong>.</p>
    </section>
    <p>Cloudflare will show you the requested permissions. If it grants any others, this connection won’t be saved.</p>
    ${details}
    <form class="actions" method="get" action="${SECRET_OAUTH_CALLBACK_PATH}">
      <input type="hidden" name="state" value="${escaped(state)}">
      <input type="hidden" name="error" value="access_denied">
      <a class="button" href="${escaped(continueUrl)}">Continue to Cloudflare</a>
      <button type="submit" class="secondary">Cancel</button>
    </form>`,
    { title: "Connect Cloudflare", formAction: "'self'", style },
  );
}
