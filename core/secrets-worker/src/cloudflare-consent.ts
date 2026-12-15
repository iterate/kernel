import { escaped, plainPage } from "./callback-page.ts";
import type { NormalizedSecretOAuthOptions } from "./secret-oauth.ts";

// This is the intended site. The account is verified only after its scopes pass.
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

// An unknown permission still fails the grant check. Only warn about known changes.
const changes = new Set([
  "ai-search.index",
  "cache.purge",
  "connectivity-directory.bind",
  "k2.produce",
  "pipelines.send",
]);

export function cloudflareWriteScope(scope: string) {
  return /[.:](write|edit|admin|revoke)$/.test(scope) || changes.has(scope);
}

const style = `
main { max-width: 29rem; gap: 1.125rem; }
h1 { font-size: 1.625rem; line-height: 1.2; letter-spacing: -0.035em; }
#account-warning {
  display: flex;
  gap: 0.75rem;
  color: inherit;
  font-size: 1.0625rem;
  line-height: 1.5;
  text-wrap: pretty;
}
#account-warning svg { flex: none; color: #bd3b36; margin-top: 0.15em; }
a.button { min-height: 2.75rem; font-weight: 600; text-align: center; }
@media (max-width: 40rem) {
  main { margin-inline: auto; padding: 2rem min(1.25rem, 5vw); }
}`;

export function cloudflareWriteWarning(request: Request, retry: string) {
  return plainPage(
    request,
    400,
    `<h1>Connection not saved</h1>
    <p id="account-warning" role="alert" data-type="error">
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01"/>
      </svg>
      <span>Cloudflare included <strong>write access</strong>. Anyone who can get this mind to act could change your Cloudflare settings.</span>
    </p>
    <a class="button" aria-describedby="account-warning" href="${escaped(retry)}">Retry with read-only access</a>`,
    { title: "Connection not saved", style },
  );
}
