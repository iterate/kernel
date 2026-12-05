# A mind's identity with no key

Jonas, 2 Dec 2026, on the board: "i think we should revisit all this cryptography stuff […] i want
to maintain the ideas for the future but have an insanely simple experience now", and then: "yes
please implement this simplification - make sure to do a clean simplification as proposed".

A mind whose config says `identity: "simple"` has no root key, no signed log and no key of any
kind. A mind without the field keeps its signed log, and nothing here changes it.

## What a simple mind is

The mind that answers at its control-plane hostname. The proof is TLS.

- **Its id** is the SHA-256 of `iterate-mind:<control-plane hostname>` (`simpleMindIdOf`). Nothing
  is made and no file is kept. The deploy refuses a config whose `mindId` is another
  (`core/alchemy/src/config.ts`). A simple mind that moves to another hostname is another mind.
- **Its one document** is at `GET /.well-known/iterate`. Nobody signs it.

```json
{
  "version": 2,
  "mind": "<64 hex: the hash of the hostname>",
  "hostnames": ["iterate.example.com"],
  "owners": [{ "emailHash": "<sha256 of '<mind id>:<address>'>" }, { "pattern": "*@example.org" }],
  "issuer": "https://iterate.example.com",
  "client_id": "https://iterate.example.com/.well-known/iterate",
  "client_name": "iterate.example.com",
  "redirect_uris": [
    "https://iterate.example.com/secrets/oauth/callback",
    "https://iterate.example.com/sign-in/mind/callback"
  ],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

A reader believes it only where it read it (`readSimpleIdentity`): https, no redirect, a small
body, and the document must name that hostname, the id that is the hostname's, and its own address
as `client_id`.

The document is also the mind's OAuth client metadata document. A mind with a signed log answers
its client metadata at `/.well-known/iterate-client`, so it is a client too: of the sign-in with
a mind, and of a meld. A meld's token names, for every mind, the hostname that its documents
answered at over TLS as the grant was made, and the id that is that hostname's
(`core/auth-worker/src/authorize.ts`, `oauth.ts` `mindOfToken`). It never names the id that a
signed log's key proves: the log is public bytes, so whoever holds the hostname as a meld is
granted could serve it again. A request that such a mind signs with its key proves that id, as
before.

## The meld is an OAuth grant

Mind N wants to reach mind A. N's vault is the OAuth client, as it is of any provider:

```js
import { meldOAuthOptions } from "iterate/simple-identity";
const { path, options } = meldOAuthOptions({ to: "iterate.a.example", from: config });
const { authorizationUrl } = await itx.secrets.beginOAuth(path, options);
// a member of N opens authorizationUrl
```

`iterate/simple-identity` is a module of the npm package, for a repo's own build and tests. It
is not among the modules that code loaded in a mind can import
(`core/lib/src/publication-check/platform-entries.ts`): such code spells the same options itself, as
`/repos/connect` does (`meld.ts`, with a test that holds them equal to `meldOAuthOptions`).

The vault keeps the token as the secret `/secrets/meld.<A's hostname>` and refreshes it. No code
of N reads it. `itx.minds.get("<A's hostname>").fetch(request)` of a simple mind sends the request
with that token (`core/boundary-worker/src/rpc.ts`), and A's boundary stamps it in `x-itx-mind`,
as it stamps a request that a mind with a key signed (`core/boundary-worker/src/stamp.ts`). What
a mind may do at A is A's own code's rule, as before.

**Who approves at A** (`core/auth-worker/src/authorize.ts`):

- a member of A, on the consent page ("Let the mind at N in?"), or
- nobody at A: the person in the browser is not signed in at A as a member, so A sends them to
  sign in with their mind, N. N's consent page asks its member once ("Sign in to A with this
  mind?"). A then knows that a member of N sits in the browser, and gives N its meld with no page.

So the person's part of a meld is one link and one press, on their own mind.

The grant has the scope `meld` alone, and reaches nothing that a member's token reaches: the API
and the MCP server refuse it.

## What a simple mind sends where a mind with a key sends a signed statement

A simple mind's vault signs nothing (`core/secrets-worker/src/secret/durable-object.ts`). Where a
mind with a key sends a statement in `iterate-auth-statement`, it sends
`Authorization: Bearer <the access token of /secrets/meld.<the other mind's hostname>>`:

- **To an iterate Cloud** (the token exchange, the refresh, an installation's token, an ask): the
  Cloud's document `GET <cloud>/.well-known/iterate-cloud` names the mind that runs it, `mind:
  "<control-plane hostname>"`, and the vault sends the meld with that mind (`brokeredByMeld`). A
  Cloud that names none is not asked.
- **To a secret's proxy** (`proxy: { mind, url }`): the meld with `proxy.mind`, which is a
  hostname. A request with an `authorization` of its own is refused.

The token leaves only for an origin in the meld's own `urls`, so the meld is made with the
Cloud's or the proxy's origin beside the other mind's own (`meldOAuthOptions({ urls })`). The
meld's log says each such use (`secret/operated`, verb `meldTokenFor`). A bearer binds no path and
no body, as a statement does: the receiver reads them of the request.

**The receiver**, a Worker of the other mind's account, asks that mind's auth Worker which mind
the token is, over a binding to the entrypoint `Melds` (`mindOfToken(token)` alone,
`core/auth-worker/src/rpc.ts`), and whether the mind was let in over `Enrolments`. A member lets a
simple mind in on `/minds` as any other: the page reads its document, and the rule names its id
and no key.

## Sign in with your mind

A is the client, N the server, scope `mind-sign-in` (`core/auth-worker/src/mind-sign-in.ts`). A
exchanges the code and asks N once who that was: `POST /sign-in/mind/member` with `{ token }`
answers `{ mind, user, member: true }`, and the grant ends with the answer. No address and no
name leaves N. No statement is signed.

A sign-in to an app with a mind that has a signed log keeps the signed statement (the vouch).

## Owners

The document names each owner as a hash of the address, and each pattern `*@<domain>`.
`GET /owners/proof?domain=` answers a person signed in with a proven address whether the simple
mind at that domain names them.

## What is tested

- `core/lib/src/simple-identity.test.ts`: the id, the owners' hashes, the reader's refusals, which
  client is a mind, what the vault is told.
- `core/auth-worker/src/simple-meld.test.ts`: two minds end to end. The one-press meld, a meld
  that a member approves, the token that answers once, the scopes' refusals, the documents, and a
  mind with a signed log beside a simple one.
- `core/boundary-worker/src/mind-stamp.test.ts`, `rpc.test.ts`: the stamp of a meld's token, and
  `fetchForMind` of a simple mind.
- `core/alchemy/src/config.test.ts`: the id that the deploy takes.
- `core/secrets-worker/src/secret/by-proxy.test.ts`, `cloud-client.test.ts`: the meld's token in
  a statement's place, and each refusal.
- `core/auth-worker/src/minds-page.test.ts`: a simple mind on `/minds/published`.

## What a simple mind takes from a mind with a key

**A signed request** (`iterate-auth-statement` on a fetch to one of its hosts): its auth Worker
reads the signer's log and checks the signature, as any mind's does, and the boundary stamps the
mind in `x-itx-mind` (`core/auth-worker/src/mind-fetch.ts`, `mindSignerOf` with `simpleToo`). It
needs no key of its own for that. What the mind gets is the answering code's rule: so a host of a
shared channel tells a simple mind that the channel has more (/repos/connect `nudge`), with no
poll. **Every other statement of a mind** (events that a `mind_melds` rule lets it add, a vouch)
is refused as before.

## What a simple mind does not do

- **`itx.minds.get(hostname).deliverEvents`** throws on a simple mind: the delivery is signed. A
  simple mind sends events to another mind with `.fetch(request)`.
- **Readers of the signed log in a mind's own code** (`publishedMindOf` and its callers) do not
  know a simple mind. `mindAt(hostname)` reads either kind.
- **`iterate deploy` has no flag for it.** The config field is the switch.

## The way back to a signed identity

The document has a field `log` for the address of a signed log. A genesis that a person's key
signs later names the simple id in `alsoKnownAs`. A reader that knows version 2 alone passes the
field over.
