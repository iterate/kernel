# The iterate CLI

The `iterate` command: each call talks to one mind, addressed by its control-plane hostname
(`iterate/mind-api`; `example.com` is read as `iterate.example.com`),
and a machine keeps a [profile](#profiles) for each mind it uses.
Requires Node >=22 (Node 24.7+ for creating or verifying ML-DSA-65 identity keys); no Bun runtime. It is part of the SDK's package, [`iterate`](../../../core/lib/README.md),
and every connection it makes is the Node client's ([`iterate/node`](./node.ts)).

```sh
npx iterate                               # offline help
npx iterate deploy                        # a new mind in your own Cloudflare account
npx iterate cloudflare sign-in --file f  # a kept sign-in, for deploys with nobody at the page
npx iterate identity show example.com     # the mind's id, and where its identity key is
npx iterate login example.com             # sign in, and make it the profile's mind
npx iterate login example.com --device    # approve from a phone, when the issuer offers it
npx iterate whoami
npx iterate repl --context /notes         # local Node REPL
npx iterate itx run --eval 'return await itx.whoami();'
npx iterate mcp claude                    # the command that adds the mind's MCP server to Claude Code; also codex, grok, agy
npx iterate use-my-computer --name myComputer
npx iterate tunnel 5173 --name blog       # a local port on blog.<address>
npx iterate provide ./whatsapp.ts         # a local file's functions as itx.whatsapp
iterate daemon install                    # from a fixed release, after configuring host.json
npx iterate git setup git.example.com     # plain git at the mind's git host, with this computer's sign-in
npx iterate logout
npx iterate fs read ./notes.md            # a file's bytes on stdout; also write, stat, lstat, ls, mkdir, mv, rm
```

`--mind <address>` names another mind for one command. A mind's API is
`https://<address>/api`, and its issuer is whatever the API's protected-resource metadata
names (RFC 9728): the CLI finds it, registers itself there (RFC 7591), and signs in with PKCE and a
loopback callback for the API as the resource (RFC 8707). The sign-in is kept per resource in
`${XDG_CONFIG_HOME:-~/.config}/iterate/sessions.json`, mode 600, and refreshed before a connection
when it ends within the minute. `ITERATE_MIND_TOKEN` supplies a token for scripts and replaces
the sign-in. `ITERATE_SKIP_BROWSER_OPEN=1` prints the sign-in URL without opening a browser.
`logout` ends the sign-ins at the issuer, when it can revoke, and forgets them.

In a sandbox of a mind the CLI needs no sign-in and no profile. The platform sets `ITERATE_MIND`
(the mind's address) and `ITERATE_SANDBOX` (the sandbox's context path) for each command. With
both set, and no `--mind` and no `ITERATE_MIND_TOKEN`, the CLI sends no bearer, and the sandbox's
egress serves the API as the code of the sandbox's own context. The variables are a hint and no
credential: on any other computer they give a 401. `provide` there lends on the sandbox's context
and prints `itx.cd("<sandbox path>").<name>`. A sandbox whose requests the mind filters (a rule for
`itx.fetch`) gets no such session, and the CLI says so. `tunnel` does not work from that session
yet: its fetch route rides a member's lend on `/`.

### Login without a browser

`iterate login --device` signs in a computer whose browser nobody sees, such as a remote machine or
an agent's, when the mind's issuer offers the device flow (RFC 8628,
`device_authorization_endpoint` in its metadata). The person opens the printed page on any device,
or scans the QR code, checks the code and approves. It is the default over SSH (`SSH_CONNECTION`),
on Linux with no display, and under a coding agent; `ITERATE_LOGIN_FLOW=browser` or `=device`
overrides that. With an issuer that does not offer it, the CLI prints the loopback flow's URL
instead, which needs this machine's localhost. Every login prints whom it signed in.
`--expect-user` ends and discards a session for anyone else.

In a terminal with colors, the QR code is drawn as `qrencode -t ANSI` draws it; without colors (a
pipe, `NO_COLOR`, `TERM=dumb`) as half blocks in the text color. `FORCE_COLOR=1` forces the colors.
The link under the code works everywhere.

## Git with the mind's sign-in

`iterate git setup git.example.com` lets plain `git clone`, `git pull` and `git push` work at a
host where a mind serves its repos. It signs this computer in to the mind when it is not signed in
(the mind is the host without its first label; `--mind` names another), and writes two things
into git's global config for that one host:

- the credential helper `iterate git-credential`, with the inherited helpers cleared for this
  host, so no keychain and no password window is asked for it;
- the request header `X-Iterate-Git: 1`, which is public and proves nothing: it tells the host
  that this git has the helper, so the host answers 401 and git asks it.

The helper hands git a token for that one hostname, which the mind's issuer exchanges the CLI's
session for (RFC 8693; `core/auth-worker/src/host-tokens.ts`). It opens nothing else of the mind,
it ends within the hour, and the issuer asks at every use whether the session is still held and
its person still a member. It is kept in `sessions.json` beside the session, under the host's
origin, and git sends it as the password of Basic.

With no sign-in, the helper signs in while git waits when a person is at the terminal. With
nobody there (no terminal, `GIT_TERMINAL_PROMPT=0`, a coding agent) it prints the setup command
and git stops without asking for a password. Run under `npx`, the setup names the helper as
`npx --yes iterate git-credential`; otherwise by the Node and the file that ran it.

In a sandbox of the mind, `iterate git setup <host>` signs nobody in. The helper there reaches
the mind as the code of the sandbox's own context, mints a write token for the one repo that git
names (`itx.cfArtifacts`, five minutes, kept nowhere) and hands it to git, and the host passes it
on. A sandbox whose requests the mind filters has no such session, and so no git.

Not tried on macOS or Windows.

## Deploy a mind

`iterate deploy` puts a mind into your own Cloudflare account, at its own domain. It is one
program with no model in it: it asks for the account and the domain, writes the one input of the
stack's script ([core/alchemy](../../../core/alchemy/README.md)), and runs that script from this
computer. Its code is [deploy.ts](deploy.ts) and [cloudflare-access.ts](cloudflare-access.ts).

```sh
npx iterate deploy                                   # a person at a terminal: two questions
npx iterate deploy --new-account --domain ada-labs.com --buy
CLOUDFLARE_API_TOKEN=… npx iterate deploy --account <id> --domain example.com --owner you@example.org
```

What it does, in order:

1. **Cloudflare.** You approve a code on Cloudflare's page (the device flow, with the `cf` CLI's
   public client: no secret, no server of iterate's). The access lives about an hour and is not
   renewed. It is kept in the CLI's config folder until a deploy works, then revoked, so a second
   run asks for no second approval. Pass `--new-sign-in` to drop it and sign in with another
   Cloudflare login. `CLOUDFLARE_API_TOKEN` replaces the sign-in.
   - The sign-in asks for what one deploy of the stack needs and for nothing more (never "Account
     API Token Provisioning"): `STACK_SCOPES` in [cloudflare-access.ts](cloudflare-access.ts) says
     which resource needs each scope. One scope more is asked for and not needed: AI Gateway's
     read (`CARD_SCOPE`), which says whether the account has a payment card. A kept sign-in
     (`iterate cloudflare sign-in`) does not ask for it.
2. **The account.** One that you selected on Cloudflare's page, or a new one in your name
   (`--new-account`): one Cloudflare login can own several accounts (up to five extra), giving the
   mind a clean, separate place. An approval covers only the accounts selected on that page, so for
   a new account, or one you did not select, Cloudflare asks once more.
   - **A payment card comes first.** When Cloudflare says that the account has no card on file
     and Workers Paid is off, the command's first step is the card: it opens the account's
     billing page and waits until the card is there, before the domain and before Workers Paid.
     The card is typed on Cloudflare's page. The command takes no card and buys nothing at this
     step. If it stopped (or nobody is at the terminal), it prints the command that goes on:
     `npx iterate@latest deploy --account <id>`. An account with a card is asked nothing. When
     the card cannot be read (a kept sign-in or a token without the scope), the command goes on
     as before, and the step for Workers Paid says that Cloudflare's page asks for a card.
   - **Workers Paid and R2 come next, and you turn them on yourself.** For each one that is off
     the command says so before the domain and before anything is deployed, opens its page at
     Cloudflare (`productSteps`) and waits until it is on. Off means Cloudflare refused the
     read, and the account's line shows its words. A read that failed is not a fact: a 429 or a
     5xx is read again, and after three the command stops with nothing changed and says to run
     it again. The command turns on neither and asks for no billing access: one sign-in at
     Cloudflare is the whole of it. (Until 1 Dec 2026 it offered to turn them on, after a
     second approval at Cloudflare for `billing:write`, in the middle of the run.)
3. **The domain.** One unified list puts **Buy a brand new domain** at the top (available names
   made from your name with their yearly price, plus **Enter a brand new domain name and buy
   that** to type a domain or keywords) and **Use an existing cloudflare zone** right below it. If
   a typed domain is taken and not yours at another registrar, the command checks alternatives made
   from its stem and shows them in the same picker. It
   asks before it buys, with the price; `--buy` is the yes. Cloudflare charges the account's
   payment method and registers the domain to a contact. An account that registered a domain
   before has a default contact, and the purchase takes it. For an account with no registration
   you type the contact in the terminal (name, email, phone, address): it goes to Cloudflare
   inline with the purchase (`contacts.registrant`), is shown back to you first, and is kept in
   no file. A purchase that Cloudflare refuses says why: a contact that it does not take is
   typed again, and for anything else the command opens Cloudflare's page where that is set (a
   payment method, the registration agreement). Whether a new account buys before it accepted
   the agreement on Cloudflare's page is not yet seen; when it does not, that page is the one
   step left. With nobody at the terminal the purchase names no contact.
   A domain from another registrar you add on Cloudflare's own page, and the command waits until
   the account has it; once the zone appears as pending, it prints the nameservers to set and
   reminds you to turn DNSSEC off at the current registrar first. The mind takes a whole domain that
   nothing else uses, so it can be the domain's site, mail and apps (a new one is best; a subdomain
   works when it is a zone of its own). A domain of the account with a route of
   another Worker, or with an A, AAAA, CNAME or MX record, is in use: the command says what is
   there and asks before it goes on. With your yes (or `--erase-records`) it erases every DNS
   record and Workers route of that domain, right before the deploy and after every other check.
   Every run, a new mind's and a later one's, leaves each domain of the mind with HTTP/3 on and
   0-RTT Connection Resumption off: it reads both settings and writes one that differs, before
   the deploy and before it erases anything ([zone-protocols.ts](zone-protocols.ts) says why).
   The settings are the whole domain's. `--plan` says what a deploy would turn, and writes
   nothing.
4. **Telemetry: no token.** The deploy makes no telemetry tables (`events`, `logs`, `spans`), and
   no bucket or Pipelines stream for them. The mind reads Cloudflare's own datasets and `metrics` through
   `itx.telemetry.query`, with no token. A mind
   whose tables an earlier deploy made with a token keeps that token in the stack's state.
5. **Zero Trust.** An owner proves their address through Cloudflare Access, which needs the
   account's Zero Trust organization. When the account has none, the command first sets one up
   through Cloudflare's API, as the script would, with a team name that Cloudflare picks. When
   Cloudflare refuses that because Zero Trust was never turned on, it opens the account's Zero
   Trust page (`https://one.dash.cloudflare.com/<account id>/`): choose a team name and the Free
   plan there. Cloudflare may ask for a payment method and charges nothing for the Free plan.
   With nobody at the terminal it stops with that page's address. Whether Cloudflare allows the
   set-up through the API on an account that never had Zero Trust is not yet seen.

6. **The config**, which is the script's one input, written to
   `${XDG_CACHE_HOME:-~/.cache}/iterate/deploys/<stage>/config.json` and printed (with any
   sensitive keys redacted) to stdout after the deploy:
   - `controlPlaneHostname`: `iterate.<domain>`. `--control-plane-hostname` names another: the
     domain itself, or one label under it.
   - `ownerEmails`: the owner, who is the Cloudflare login unless `--owner` names another address.
     The address must not be at the mind's own domain.
   - `mcpTarget`: none, unless `--mcp-target mcp` names the method of the config's class that
     says what the mind's own MCP server offers (the default config's is `mcp`)
   - `ownerEmailPatterns`: none, unless `--owner-email-patterns '*@company.example'` names some
     (a comma between two; `none` takes them away). A pattern makes every address at exactly
     that domain an owner: the person proves the address with Cloudflare Access and adds a
     passkey. The domain must not be the mind's own.
   - `devMind`: absent, unless `--dev-mind` makes a new mind a dev mind, for tests: an owner who
     proves their address with Cloudflare Access is signed in with no passkey. It holds on a mind
     where no passkey was ever added, so the flag is refused over a mind that is there and is none.
     With `--owner dev-mind-owner@iterate.com` or `--owner-email-patterns '*@iterate.com'`, a
     person or an agent of iterate signs in by the code that Cloudflare mails there.
   - `alchemy.stageName`, the middle of every resource's name (`iterate-<stage>-auth`): never
     asked. It is the domain with `-` for each dot, cut to 32 characters, with `z` first when
     the domain starts with a digit.
   - `topology: "full-cloudflare"`, and `cloudflare`: the account and the one domain.
   - `mail`: absent, unless `--mail-forward-to <address>` names where each mail to the mind is
     forwarded as it arrived ([core/alchemy](../../../core/alchemy/README.md#the-one-input)). The
     address must be a verified destination address of the account's Email Routing, which a
     person adds in the dashboard; while it is not, every mail to the mind fails for its sender.
     Every mail is on the log before the forward: a refused forward does not cost the mail its
     place there.
   - `cloudflare.egressGatewayWorker`: absent, unless `--egress-gateway <Worker name>` names a
     Worker of the account that carries what a mind's `itx.fetch` sends out of the stack, each
     request with its secret in ([core/alchemy](../../../core/alchemy/README.md) says what does not
     go through it). With none, the stack binds no gateway and Cloudflare's own fetch sends.
   - `mindId`: for a new mind, the id of the identity that the command makes right before the
     deploy ([The mind's identity key](#the-minds-identity-key)). A mind that is there already
     keeps its own.
7. **The kernel.** Which one a deploy builds:
   - **A new mind:** the repo that `--kernel-repo <address>` names, at its `main`
     (`--ref <branch>` takes another branch). With no flag it is iterate's own,
     `https://git.iterate.com/repos/kernel`. The mind clones the same repo at birth, at its
     `release` (its `main` while there is none). The command fetches it into
     `${XDG_CACHE_HOME:-~/.cache}/iterate/kernel` with git, sending no credential.
     The mind's `/repos/config` is cloned at birth from `--config-repo <address>`, with no flag
     from `https://git.iterate.com/repos/config-template`, and each repo that its package.json
     names (`"@repos/stdlib": "../stdlib"`) from beside that address. The mind clones with no
     credential. So before anything changes the command asks each of those addresses for its
     `main` with none, and stops with the ones that did not answer.
     `--repo /repos/<name>=<address>`, once for each repo, says where the mind clones that repo
     from, and wins over what package.json says of it. An address is the repo's page in a mind's
     git app: `https://git.<domain>/repos/<name>` is its `release` (its `main` while there is none),
     `.../repos/<name>/tree/<branch>` a branch (all that follows `tree/`), and
     `.../repos/<name>/commit/<id>` one commit, by its whole id of 40 characters. The mind's own
     `main` of that repo starts there. `--kernel-repo` and `--config-repo` take the same forms,
     and `--repo` may name `/repos/kernel` or `/repos/config` in their place. A commit's id cut
     short, a file's page (`blob/`) and a folder under a repo are refused.
   - **A mind that is there:** its own `/repos/kernel`, read with the Cloudflare access the
     command holds. Nothing is fetched from outside the mind. So a deploy for another reason
     builds the same kernel again, and a new kernel arrives by a pull or a merge into that repo
     first. `--kernel-repo`, `--config-repo` and `--repo` are refused here: they are for a
     birth.
   - **`--source <folder>`:** a checkout on this computer, whatever it holds, over any mind. For
     someone who works on the kernel, and for the mind that hosts the source.

   The folder the command runs in is never the kernel by itself. The kernel is installed with
   pnpm (using local `pnpm` when its major version matches `packageManager`, otherwise
   `npx --yes <packageManager>`).
   A source from before the one Alchemy script is refused, before anything changes.

8. **The deploy**: `pnpm exec alchemy deploy alchemy.run.ts --stage <stage> --yes` in core/alchemy. Its output goes to
   `deploy.log` beside the config. A new state store can refuse the run that made it ("State
   store request failed"): the command then deploys once more by itself. So it does, a minute
   later, when Alchemy did not see the event queue's new consumer bound to the boundary Worker
   (`ConsumerScriptUnbound`): Alchemy reads it back for 60 seconds only, and on a slow Cloudflare
   API the consumer is there and the next run finds it. While the deploy runs, a line each 30
   seconds names the resources still being made. Any other failure, or a second one, prints
   the log's last lines and its path. Run the command again on the same computer: it goes on
   with that deploy ("A deploy that stopped", below). Then it reads the boundary Worker's
   settings again, up to five times two seconds apart, and checks that `DEPLOY_CONFIG` is the
   config it deployed and that `MAIL_FORWARD_TO` is there exactly when the config names
   `mail.forwardTo`. When all is held, one line says so, with the forward's address. When no read
   answers, a warning says that the check did not run; the deploy succeeded. A miss is a fault of
   the release, which a second run does not mend: its error comes at once, the command still does
   every later step, and then it ends non-zero with the same error, which asks for a report. Then the command waits for
   the mind's first pages ("No page is opened until it loads", below). On a dev zone the whole
   command took 2 min 14 s (18 Nov 2026): the deploy 1 min 50 s, the wait 20 s.

**A mind that is there already.** When a route of the domain names a mind's boundary Worker, the
command reads that mind's own config from Cloudflare (the boundary Worker's variable `ITERATE`),
shows it, and deploys over it. The deploy starts from the whole config that the mind was deployed
with, which the stack keeps in the boundary Worker's variable `DEPLOY_CONFIG`, so every field
stays, the sandboxes' image, the mail forward and the egress gateway among them. `--owner`,
`--control-plane-hostname`, `--mail-forward-to`, `--egress-gateway` and `--zones` each replace what
the mind has; `--mail-forward-to none` removes the forward, and `--egress-gateway none` the gateway.
`--zones a.example,b.example` is the mind's whole list of domains, its first domain first: the
stack makes a new domain's records, routes and mail (it takes over an Email Sending domain that is
there), and deletes those of a domain that left the list. It
asks first; `--yes` is the yes. No file of an earlier deploy is needed. A run over a mind with a
sandbox image planned no changes and took 29 s (18 Nov 2026).

- A mind deployed before the stack kept `DEPLOY_CONFIG` is refused, with nothing changed: deploy
  it once with core/alchemy's script and its own config, then the command works over it.
- A mind of iterate's earlier stack (its boundary Worker has no variable `ITERATE`) is refused
  too. The command does not move such a mind, and never offers to erase its domain: iterate
  moves it.

**A deploy that stopped** before its end (a failure, or Ctrl-C) leaves the stack's state store
(the Worker `iterate-<stage>-state`) and what else it made, the domain's records among them, and
no mind yet. A destroy leaves the store too ([Erase a mind](#erase-a-mind)). When the account has
the store and no mind's boundary Worker, the next run decides by what is there:

- **This computer holds the config of that stage, account and domain** (`config.json` above,
  written by the earlier run): it says "This computer holds the config of an earlier deploy of
  this mind (…), and the account holds its stack's state store: going on with that config", and
  deploys with it: the same mind id, owners and hostname, but for what a flag names. It asks
  nothing about the domain's records and erases none. Its deploy takes over (Alchemy's
  `--adopt`) what the earlier one made and had not yet recorded in the state, such as a
  telemetry stream that was under way at the stop.
- **No such config, and nothing else of the stack**: the domain is not in use (a destroy leaves
  only a `_dmarc` record, which is no use) and the account holds none of the stack's other
  Workers. The store is a destroy's leftover: the command deploys a new mind there, with a new
  identity. This deploy takes over too: a stack that stopped before its first Worker and its
  first record reads the same from outside, and after a real destroy nothing is there to take
  over.
- **No such config, and more of the stack** (the deploy began on another computer, or the cache
  is gone): the command makes no second identity for the mind. It says what is there and stops,
  with nothing changed. Run it on the computer that began the deploy, or erase the half-made
  stack ("Erase a mind", with a config of that stage and account); the command then deploys a
  new mind there. `--erase-records` erases no record of a half-made stack.

When a deploy stops after the boundary Worker already exists, `${XDG_CACHE_HOME:-~/.cache}/iterate/deploys/<stage>/deploying.json`
stays on disk until `deployStack` finishes. Rerunning the same command on this computer resumes
that unfinished deploy without asking for `--yes`, passes `--adopt` to take over any resource
that was under way at the stop, and reports the mind as deployed (not updated) when finishing a
first deploy. Running from another computer (without `deploying.json`) treats it as a deploy over
an existing mind and asks before going on.

**No page is opened until it loads.** A deploy that Cloudflare took is not yet a mind that a
browser reaches: a new domain's DNS records, its certificate and its routes can come late. So
after the deploy the command reads, from this computer, over HTTPS and with no redirect followed,
the pages that a browser asks first, every 3 seconds, until all of them worked five times in a
row:

- `https://<control plane>/sign-in` answers 200.
- `https://<zone>/` answers below 400.
- For a new mind, `https://<control plane>/sign-in/access` redirects to the account's Cloudflare
  Access sign-in. It is the first owner's one way in, and until the Access application is live
  the page there refuses.

Setup goes on at `https://<control plane>/`, which redirects to the mind's home URL.

Each 30 seconds a line names the page that does not work yet and its answer (`answered 522`,
`gave no answer (ENOTFOUND)`, a certificate's error). After 10 minutes the command says so and
asks whether to wait 10 minutes more, as often as you like. With nobody at the terminal, or
after a no, it still posts the mind's identity and prints the config, then prints setup's
address, opens nothing and ends non-zero. Run the command again to check again: it deploys over
the mind. The check is this computer's view: a browser with another resolver can still differ.

After the deploy, once the mind is answering and its identity is posted, **the way to setup also
signs this computer in to the mind**, so `iterate` commands reach it at once. The command prints a
short link to this computer's own sign-in listener (`http://localhost:<port>/start`), waits for
Enter and opens it. On a new mind the browser goes to `https://<control plane>/sign-in/access`:
Cloudflare Access mails the owner a code, the owner adds their first passkey, and the browser goes
on to the mind's consent page for the CLI, signed in. After **Allow** the browser comes back to the
listener, which sends it on to `https://<control plane>/`. Over SSH or headless Linux, or for a
coding agent, the device sign-in prints the same way in, ending at the approval page with its code
filled in. The command waits up to 30 minutes for the browser (the device code lasts 5). A failed
sign-in does not fail the deploy: the command says to run `iterate login <control plane>`. A
computer with no mind in any profile takes the new mind as its default profile's.

A redeploy from a computer that has a sign-in to the mind opens `https://<control plane>/`.
`--no-sign-in` keeps the old end: setup's page alone. With `--no-setup`, or with nobody at the
terminal and no coding agent (a CI job), nothing is signed in and the command prints setup's address
without waiting or opening a browser.

**On a first deploy, the command offers the mind's MCP server to the coding agents on this
computer**: Claude Code, Codex, Grok and Antigravity, each one whose command (`claude`, `codex`,
`grok`, `agy`) is on `PATH`, all ticked. Each gets the server for all your folders under the name
`iterate-<control plane with - for .>` (`iterate mcp <client>` prints the command), and signs in to
it itself at its first use: one **Allow** in a browser that is signed in to the mind. `--mcp
claude,codex` (or `all`, or `none`) answers the question, also for a coding agent or a redeploy.

**It handles the expected way alone.** A run that stops says why. Run it again on the same
computer: each step reads what the account has, and a deploy keeps what it made. A coding agent
can run and supervise it: with nobody at the terminal each choice comes from its flag
(`iterate deploy --help`), and a missing one is named.

### Deploy with nobody at Cloudflare's page: a kept sign-in

A CI job, or a script that updates your minds, deploys by the same command and the same sign-in
as a person. The person signs in once and keeps the sign-in; each deploy then renews it.
Hand a kept sign-in only to code that no pull request can change: the CLI and the stack from a
checkout of your own default branch (`node <checkout>/core/lib/bin/iterate.js deploy --source
<checkout>`), or a CLI release that only your default branch can publish. A CI run of a pull
request that can publish a package or push a mirror can also put its own code there.

```sh
npx iterate cloudflare sign-in --file ~/.iterate-cloudflare-sign-in.json      # once, a person
ITERATE_CLOUDFLARE_SIGN_IN_FILE=~/.iterate-cloudflare-sign-in.json \
  npx iterate deploy --account <id> --domain example.com --yes --no-setup < /dev/null
npx iterate cloudflare sign-out --file ~/.iterate-cloudflare-sign-in.json     # the end of it
```

- **`iterate cloudflare sign-in`** opens the deploy's page with the deploy's scopes and
  `offline_access`. Select only the mind's account.
  A grant that lacks a scope, or comes with no refresh token, is revoked and nothing is kept.
  `--file <path>` keeps it in a new file of mode 600. `--print` prints it as one JSON document
  on standard output, for a pipe into a secret store (`| doppler secrets set NAME > /dev/null`,
  `| gh secret set NAME`); it refuses a terminal. The tokens never go through a flag's value,
  which stays in the shell's history and in the list of processes.
- **`iterate deploy`** with `ITERATE_CLOUDFLARE_SIGN_IN_FILE=<file>` uses it as a sign-in: the
  same check of the granted scopes, the same words. It does not revoke it at its end.
  `CLOUDFLARE_API_TOKEN` set as well is refused. An account that the sign-in does not cover is a
  stop: nobody is there to approve another.
- **`iterate cloudflare sign-out`** revokes both tokens at Cloudflare and deletes the file (or
  reads the JSON on standard input: a secret store's copy is yours to delete). It lists the API
  tokens that deploys made in the accounts it reached (`iterate-<stage>-telemetry-catalog` and
  `-analytics`): **a token made through a sign-in outlives the sign-in's revocation** until you
  delete it. Deleting them turns off the mind's telemetry until its next deploy.
- **`iterate deploy --plan`** changes nothing: over a mind that is there, with the same sign-in,
  source and config as a deploy, it writes the stack's plan (one line a resource: `noop`,
  `update`, `create`, `delete`, …) to `plan.log` beside the deploy's config. A caller with nobody
  at the terminal reads it before it deploys.

**What a kept sign-in can do: everything that a deploy can, in the accounts you selected.** It
writes Workers, DNS records and every other resource of the stack, and cannot mint API tokens or
OAuth clients. Keep it where you keep a production secret: a file of mode 600 on a computer that
only you use, or a secret store. End it with `iterate cloudflare sign-out` when you no longer need
it.

**Each renewal replaces the refresh token** (Cloudflare's rotation, measured 18 Nov 2026). So:

- The command renews the access token when it has less than 20 minutes left, and writes the
  renewed sign-in to the file (a temporary file and a rename) before it uses it. From then on
  the earlier refresh token is stale: **copy the file back to your secret store after every
  run**, whatever its exit code.
- When the file cannot be written, the renewed sign-in goes to the CLI's config folder
  (`cloudflare-sign-in-renewed-<time>.json`) and the command stops: the words name both files.
  When that write fails too, the renewed sign-in is revoked and you sign in again.
- **One command at a time on one sign-in.** The command holds `<file>.lock` while it runs and
  refuses a second one. The lock sees only this computer: a secret store's caller runs one deploy
  for a sign-in at a time (GitHub Actions: one `concurrency` group for the jobs that use it).
- **A sign-in that no longer works** stops the command with exit code 3 and "The kept sign-in
  at Cloudflare in <file> no longer works (Cloudflare: …)". A person signs in again. An outage
  at Cloudflare exits 1 and leaves the file as it is.
- Not known: whether Cloudflare keeps the earlier refresh token alive for a while after a
  renewal, and how long a refresh token lives unused. Deploy at least once a week, and watch
  for exit code 3.

## Erase a mind

The CLI has no erase command. The stack's own script erases a mind, from the source that
`iterate deploy` fetched, with the config that it wrote. It cannot be undone: the mind's contexts,
files, repos, members and secrets are gone.

```sh
cd "${XDG_CACHE_HOME:-$HOME/.cache}/iterate/kernel/core/alchemy"
export ITERATE_MIND_CONFIG="${XDG_CACHE_HOME:-$HOME/.cache}/iterate/deploys/<stage>/config.json"
export CLOUDFLARE_API_TOKEN=…   # a token of the mind's account, or: pnpm exec alchemy login
pnpm run destroy --stage <stage> --yes
```

`<stage>` is the mind's domain with `-` for each dot (`ada-labs-com`): the folder name under
`deploys/`. `--yes` is for a run with nobody at the terminal. What a destroy leaves (the state
store, a `_dmarc` record, the account's Zero Trust team, the zones) is in
[core/alchemy's README](../../../core/alchemy/README.md#what-a-destroy-leaves).

## Recover an owner

`iterate recover --domain <domain> --owner <email>` is for an owner who has no passkey left. The
mind itself has no way back for an owner: whoever holds an owner's mailbox must not hold the
mind. So the proof is the mind's Cloudflare account, as it is for a deploy. Its code is
[recover.ts](recover.ts).

The command signs in to Cloudflare as `iterate deploy` does, and asks for much less: it reads the
domain, its routes and the boundary Worker's settings, and it writes to D1. It finds the mind by
its domain (pass `--account <id>` when the domain is in more than one account), checks that the
address is one of the mind's owners, asks for a yes (`--yes`), and then runs two statements on the
auth Worker's database, `iterate-<stage>-auth-db`:

1. It revokes every passkey of that owner. A link opens nothing while one is live.
2. It adds one sign-in link, of which the database holds only the SHA-256 of its random ticket.

It prints the link, `https://<control plane>/keys/first#<ticket>`. The link works once, within 24
hours, and whoever opens it adds the owner's new passkey: pass it on as you would a password.
What the owner was signed in to (apps, terminals) stays signed in, and the owner ends it on the
mind's page `/sessions`.

## The mind's identity key

A mind's id is the SHA-256 of its first signed identity record, the genesis
([`iterate/mind-identity`](../../../core/lib/src/mind-identity.ts)). The id stays when the mind's domain, its
Cloudflare account or its keys change. A root key that signed the genesis proves that the mind is
yours. Its code is [identity.ts](identity.ts).

`iterate deploy` makes the identity of a new mind with no question, after your last answer and
before anything is deployed. It needs Node 24.7 or newer for that, and says so at its start. It
writes two files to `${XDG_CONFIG_HOME:-~/.config}/iterate/identities/`, each mode 600 in a folder
of mode 700:

- `<mind id>.key.json`: the one root key, an ML-DSA-65 key, as its 32-byte seed. It has no
  passphrase. **Keep a copy of this file**: whoever has it can change the mind's root keys, and
  without it nobody can. The command prints its path once, at the end of the first deploy. The
  key is never printed and never leaves the computer.
- `<mind id>.json`: the signed records, oldest first. The genesis names that key alone, with
  threshold 1, and the control plane's hostname. The second lists the stack's working key.

Once the mind answers, the command posts the records that the mind does not publish yet to
`POST https://<control plane>/.well-known/iterate`. No sign-in is needed: a record proves itself.
After a 5xx answer or a fault of the network it asks again after 1, 2, 4, 8 and 16 seconds, and
after nothing else: a 4xx is the mind's last word. A post that fails does not fail the deploy: the
command says what failed, and `iterate identity post` posts again.

Then the command lists the stack's working key. The stack makes an ML-DSA-65 key in the deploy and
shows it at `https://<control plane>/keys/stack.json` as a candidate: until a record lists it, the
mind signs nothing as itself and takes no statement from another mind. When the last record does
not list that key, the command writes the next record (the last one's content, with that key as
its working key for statements), signs it with the key file, saves it with the others, and posts
it. A stack on a new database shows a new key, and the next post lists it in place of the old one.
The key is read over TLS from the mind's own hostname: whoever answers there gets their key
listed.

A deploy over a mind that has an id passes the id on, signs nothing and makes no key. From a
computer that holds the mind's records it posts what is missing, and the last record again even
when the mind has it: the mind then answers that it knows the record, and that request makes its
stack deliver the events that it still owes the mind's own log. From any other computer it asks
nothing and says nothing. `iterate recover` reads the mind's config and deploys nothing, so the id stays.

```sh
npx iterate identity show example.com   # the id, the last record's hostnames, the records here and published, the key file
npx iterate identity post example.com   # post the records here that the mind lacks, and the last one again
```

Both read the id from the log that the mind publishes, so the mind must answer.

## Files of this machine

`iterate fs <op>` is one file operation on the machine it runs on (`read`, `write` from stdin, `stat`,
`lstat`, `ls`, `mkdir [--recursive]`, `mv`, `rm [--recursive] [--force]`). A failure is one JSON line on
stderr, `{"code":"ENOENT","message":"…"}`, and exit code 1. It needs no sign-in. The same
operations, as functions, are `files` of [`use-my-computer`](#use-my-computer): one implementation
([fs.ts](fs.ts)), two entry points.

## Running scripts

`itx run` executes a JavaScript function body in the mind with `itx` in scope. Use `return` for
the result. The mind records the run and its settlement; the CLI never retries a script. Scripts
execute in the mind, so local Node APIs and local files are unavailable.

```sh
iterate itx run --context /notes --eval '
  await itx.append({ type: "note", payload: { text: "hello" } });
  return await itx.readEvents(0, 10);
'
iterate itx run --file ./script.js
cat script.js | iterate itx run --file -
```

Specify exactly one of `--eval` or `--file`. `--context` is a path in the mind (default `/`).

## Use my computer

`use-my-computer` explicitly shares local command and file access. The daemon's
[computer presence](#computer-presence) exposes neither by default. This command uses
[`provide`](#provide) with `use-my-computer.ts` (`iterate provide use-my-computer.ts --name
jonasComputer` lends the same object), with a friendly default name:

- `itx.myComputer.exec(argv, { cwd?, env?, stdin?, timeoutMs? })`: run a command; answers
  `{ exitCode, stdout, stderr }` as bytes.
- `itx.myComputer.files.read(path)` (a stream), `.write(path, content)`, `.stat`, `.lstat`,
  `.readDirectory`, `.mkdir`, `.rename`, `.remove`: the same code as `iterate fs`.
- On a Mac: `itx.myComputer.mac.ask({ question, buttons? })`, `.notify({ message, title? })`
  and `.runSwift({ code })` (AppleScript and Swift, with the owner's local permissions).
- `itx.myComputer.__describe()`: usage instructions and method signatures.

Share only with a mind you trust: its callers can run local code, and `files` reaches
everything you can. Press Ctrl-C to stop sharing. The command follows the same
[recovery rules as a standalone provider](#provide).

## Tunnel

`tunnel <port>` serves `http://localhost:<port>` on a host of the mind, WebSocket
upgrades included (a Vite dev server's hot module reloading works through it):

```sh
iterate tunnel 5173 --name blog
# https://blog.example.com/ → http://localhost:5173 (mind members only). Press Ctrl-C to stop.
iterate tunnel 3000 --public   # anyone may use it; the name is random
iterate tunnel 3000 --name hello --hostname hello.tunnels.example.com
```

The URL alone goes to stdout; everything else goes to stderr. The tunnel lends the local port to
the mind as `itx.tunnels.<name>` with the fetch route `tunnel-<name>` (`itx.fetchRoutes`) whose
target is it. The route matches one hostname (`requestMatcher: { url: { hostname } }`):
`<name>.<the mind's first zone>`, or the one `--hostname` names. By default only signed-in visitors
get through. The route lives as long as the lend: Ctrl-C deletes it, and a
tunnel that dies without it leaves the host answering 502 until the mind notices, then the
route is gone too. The CLI retries transport or pager loss. If another provider
takes the name, the old tunnel exits and leaves the replacement's route alone.

### Without the CLI

A tunnel is one capnweb session: lend the mind a fetch-shaped `RpcTarget` with a fetch route
to it (`provide`'s `fetchRoute`, which ends with the lend), and delete the route on exit.
This is the whole thing (`npm install capnweb@npm:@iterate-com/capnweb`):

```js
class LocalSite extends RpcTarget {
  async fetch(request) {
    const url = new URL(request.url);
    // a WebSocket upgrade: dial ws://localhost:<port>, bridge it through a WebSocketPair and answer
    // upgradeWebSocketResponse(visitor, { headers: { "Sec-WebSocket-Protocol": local.protocol } })
    // Node's fetch decodes a compressed body but keeps its content-encoding: ask for none
    const headers = new Headers(request.headers);
    headers.set("accept-encoding", "identity");
    return fetch(`http://localhost:${port}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body,
      duplex: "half",
    });
  }
}
// the route rides the lend: set again when the platform re-attaches it, gone when it ends
// `mind.url()` is the apex of the mind's first zone
const hostname = `${name}.${new URL(await mind.url()).hostname}`;
await mind.provide(`itx.tunnels.${name}`, new LocalSite(), {
  fetchRoute: {
    fetchRouteName: `tunnel-${name}`,
    requestMatcher: { url: { hostname } },
    authRequirement: null,
  },
});
console.log(`https://${hostname}/`);
```

## Provide

`iterate provide <file>` lends a local file's functions to a mind at `itx.<name>`.
Use it for code that needs this computer's network, sessions or local state.
Node imports `.ts`, `.mts`, `.mjs` and `.js` directly. The default export returns
the methods to share. Press Ctrl-C to withdraw the lend.

```ts
// whatsapp.ts
import makeWASocket from "baileys"; // from this file's own folder's node_modules

export const description = "My WhatsApp: sendMessage(jid, content) …"; // the line a model reads

let socket; // module scope lives as long as the process, across reconnects
export default function provide({ itx }) {
  // called on every connection with that connection's mind
  socket ??= makeWASocket({/* … */});
  return {
    sendMessage: (jid, content) => socket.sendMessage(jid, content),
    async note(text) {
      await itx.append({ type: "whatsapp/note-added", payload: { text } });
    },
  };
}
```

```sh
iterate provide ./whatsapp.ts                    # itx.whatsapp (the file's name)
iterate provide ./dummy.ts --name whatsappDummy
```

By default stdout prints the address once the provider is live. With `--json`,
stdout carries a stream of state changes. Human-readable messages go to stderr.
Scripts and agents can call `await itx.whatsapp.sendMessage(…)`. The file
reaches the mind through the `itx` passed to its factory.

For a custom gadget, use a member grant and register at the root. A browser
cookie alone cannot register a gadget. Export `const gadget = "custom"` and
a `typescript` string declaring `interface Actor`. The factory also receives `signal` for
this registration and `rpcTargetOf` for returning callable objects from methods.
Expose the methods directly on the named object. Stop pending work when the
registration signal aborts. A reconnect calls the factory again.
Both standalone and daemon file providers can use `connectionSignal` to let
direct calls already in flight finish on the old connection during renewal.
Revocation or disconnection ends both signals.

For example, save this as `desk.mjs` and run `iterate provide ./desk.mjs`.

```js
export const gadget = "custom";
export const presentation = { title: "Desk", icon: "💻" };
export const typescript = `interface Actor {
  describe(): Promise<{ description: string, typescript: string }>;
  status(): Promise<string>;
}`;
export default function provide() {
  return {
    describe: () => ({ description: "Desk availability", typescript }),
    status: () => "ready",
  };
}
```

Call `await itx.desk.status()` at the mind's root. The catalogue context
`/gadgets/live/desk` records connection facts. Keep Cap’n Web references in
the session that returned them. The [connected apps guide](../../../docs/connected-apps.md)
explains the optional `presentation` fields, including `detail` and `room`,
and the recovery rules for each `lendEnded()` code. Display hints grant no
access. Keep credentials out of them.

- **Dependencies are the file's folder's.** Node resolves the file's bare imports from its own
  folder's `node_modules`, never the CLI's: install them there first (`npm install`, `pnpm
install`). A missing one is refused before any sign-in, naming the folder to install in. The CLI
  installs nothing.
- **Plain functions, no capnweb.** The CLI wraps the functions in its own `RpcTarget`: capnweb lends
  only its own copy's, which a file's own `capnweb` install is not. A plain object's own functions
  are lent, or a class instance's methods (never its fields). Arguments and answers cross as they
  are, so they must be plain data, bytes or stubs.
- **Recovery.** The CLI retries a dropped connection for about five
  minutes. It calls the default export with the new connection's mind and lends the answer
  at the same name. Each lost registration gets one recovery attempt. A
  successful registration can recover from a later loss. Direct calls can
  finish on the previous connection during recovery. Failed recovery,
  revocation, replacement, closure or recall stops the standalone provider. With `--json`, the final
  object includes `"state": "stopped"` and the matching `reason` code. Keep long-lived state in module scope and reach
  the mind through the newest `itx`.
- **Share only with a mind you trust.** Its callers run the file's functions with this
  computer's authority. Stopping `provide` withdraws its own registration.
  A replacement at the same address continues to serve calls.

For a machine that stays up, the stored sign-in refreshes itself, and the issuer keeps the grant
for as long as it does: a grant ends after 7 days with no refresh, when its person stops being a
member, or when it is revoked. `ITERATE_MIND_TOKEN` takes a token as it stands.

#### A bridge that is not a person: `--key`

A stored sign-in acts as its person, with everything that person may do. A bridge that should
lend one capability and nothing else gets a key of its own:

```sh
iterate provide ./whatsapp.ts --key ~/.iterate/whatsapp.key --mind example.com
```

- **The first run** makes a P-256 key pair, writes the private half to the file (mode 600) and
  prints a link to `<mind>/keys/enrol`. A member of the mind opens it, signs in and presses
  Allow, which asks for their passkey: the passkey signs the key and what it may do. The bridge
  waits for that, for 15 minutes, and then connects.
- **Every later run** connects with no person. Each connection asks the mind for a token with a
  statement the key signs. The token lives one hour and has no refresh token.
  `provide` tries to hand over to a new connection before expiry. In-flight
  calls can finish on the old connection while it remains open.
- **The key may do one thing:** lend `itx.<name>`, the name it was allowed for. Its `itx` has
  `provide` and nothing else, so the file cannot read or write the mind through it. With
  `--paths /integrations/whatsapp/` the link also asks for those paths, and the file's default
  export gets `append(path, { type, payload })`: it adds an event there, signed by the key.
- **Mac gadget registration** requires an enrolled key for the exact name. The mind records
  which member approved the key. Only that member can use the named bridge,
  subject to the capabilities enabled on the Mac. Use a member sign-in for a custom gadget.
- **The key has no end date.** The member who allowed it sees it on `<mind>/keys`, with
  what it may do and the day it last asked for a token, and removes it there. After a removal the
  mind gives it no new token, and its open connection ends when its token does, within the hour.
- **The file is the bridge.** Whoever can read the key file can lend that name. Keep it on the
  bridge's machine alone. The private key is read in one function (`signer` in `bridge-key.ts`):
  a TPM, a Secure Enclave or the OS keychain would go there, so the key never leaves the hardware.

## Daemon

One OS user service owns connections to the configured minds. Every supervised process is a trusted local program. A service runs continuously. A job runs to completion. A file provider is shorthand for a service that lends methods through the same daemon.

Install a fixed release of the **iterate** package and sign in once with `iterate login <address>`. In `${XDG_CONFIG_HOME:-~/.config}/iterate/host.json`, name the minds and processes this machine should run. Use absolute paths to executables, modules and sign-in directories. Shell expansion is off.

```json
{
  "gadget": "laptop",
  "minds": {
    "work": { "address": "iterate.example.com" },
    "home": { "address": "iterate.example.org", "configHome": "/home/me/.config/home/xdg" }
  },
  "defaultMind": "work",
  "services": {
    "codex": { "argv": ["/usr/bin/node", "/home/me/bridges/endpoint/bridges/codex.mjs"] },
    "calendar": {
      "provide": "/home/me/calendar.mjs",
      "name": "calendar",
      "mind": "home",
      "context": "/bridges/calendar"
    }
  },
  "jobs": {
    "sync": { "argv": ["/home/me/bin/main-sync"], "every": "2m", "onStart": true },
    "monitor": {
      "argv": ["/usr/bin/node", "/home/me/monitor.mjs"],
      "onStart": true, "onWake": true, "scheduleFromResult": true, "every": "5m", "timeout": "5m"
    }
  }
}
```

Only `minds` is required for a single mind. For multiple minds, set `defaultMind`. The daemon reads and refreshes each store’s `iterate/sessions.json` in place. It never starts interactive login. Unset `ITERATE_MIND_TOKEN`. An offline start still brings up local services and control commands.

```sh
iterate daemon check           # validate the manifest offline
iterate daemon install         # install or upgrade the running user service
iterate daemon                 # status, children, schedules, clients and live lends
iterate daemon reload          # apply computer, service and job changes
iterate daemon restart codex   # replace a single service
iterate daemon run-job sync    # run now or join an active run
iterate daemon logs monitor    # tail a private local log
iterate daemon restart         # restart the managed host after changing minds
iterate daemon uninstall       # stop and remove the OS job, retain local data
```

The OS launches `iterate daemon run` using absolute paths to Node and the installed CLI. Run it directly for foreground debugging with the service stopped. On macOS install in the logged-in Aqua session. On Linux use the systemd user manager. Enable lingering separately for a host that runs without an interactive login. Re-run install when the Node or CLI path changes.

Both child forms take an optional string-to-string `env` map. Supply a PATH for tools they launch. The daemon sets `ITERATE_DAEMON_FILE` and, if configured, `ITERATE_GADGET`. Keep credentials out of argv, env and logs. Each process has a bounded log in `iterate/host/`. Service failures back off up to a minute. A stop sends TERM to the process group and escalates after five seconds.

Jobs run at most once concurrently. Use `every` for a fixed delay after completion. A dynamic job prints a final JSON line such as `{"nextAt":"2027-01-01T12:00:00Z"}` or `{"nextAt":null}` to disarm the timer. Missed deadlines are checked at startup and after sleep. `onStart` and `onWake` request fresh evaluations even for a disarmed job. A failed automatic job retries with backoff. With `scheduleFromResult`, `every` sets the minimum retry delay on failure only. Use a nonzero exit on failure. The default timeout is five minutes. A gap over 15 seconds in a five-second wall-clock check triggers one wake evaluation after a short delay.

### Local clients

```ts
import { connectDaemon } from "iterate/node";

using daemon = await connectDaemon({ name: "calendar" });
using lend = await daemon.provide("calendar", { ping: () => "ready" },
  { mind: "work", context: "/bridges/calendar" });
{
  using itx = daemon.itx("work");
  console.log(await itx.whoami());
}
await daemon.closed;
```

Acquire a fresh root for each operation. The daemon restores eligible providers
on each authenticated connection, including renewal. A file provider's factory
runs again with the new root. A dropped socket can interrupt a call. Check
its effect before retrying. The newest accepted lend wins for the same mind,
context and name. Disposing the handle or closing the local client ends its
lend. A supervised client exits when the local daemon goes away.

The loopback WebSocket rejects browser origins and requires the random token in `iterate/daemon.json` (mode 0600). Anyone able to read this file can act as the signed-in user on **every configured mind** and control the supervised processes. Keep it private. Use standalone `iterate provide --key` for an independently authorized bridge.

## Profiles

One machine can hold several minds side by side. A profile names one mind. Profiles live in
`${XDG_CONFIG_HOME:-~/.config}/iterate/minds.json`, and the sign-ins in `sessions.json` beside it,
one per mind, so a sign-in to one mind never replaces another's. Selection order is `--config`,
the profile the current folder or a parent of it is mapped to, the default profile, the only
profile, then `default`. `iterate login <address>` points the selected profile at the mind.
`--mind <address>` names another mind for one command, with that mind's own sign-in.

```sh
iterate login example.com                  # the profile `default`
iterate config set --name lab              # a second profile
iterate --config lab login example.org     # sign it in; the first sign-in stays
iterate whoami                             # iterate.example.com
iterate --config lab whoami                # iterate.example.org
iterate --config lab provide ./whatsapp.ts # both can run at once, each in its own terminal
iterate config set --name lab --set-workspace   # in a folder: commands there use `lab`
iterate config use lab                     # make it the default
iterate config list
iterate config get
```

A command that needs a sign-in starts one when the profile's mind has none, `whoami` included.

## Node REPL

`iterate repl` opens a local Node REPL with the mind's context as `itx` (`--context`, default
`/`) and the transport's `RpcTarget` constructor. Top-level `await`, Node APIs and `.load` are
available. The bindings remain available after `.clear`; `.exit` releases the context and the
connection. A lost connection ends the REPL visibly; it never silently repeats your commands.

## Development

The launcher (`core/lib/bin/iterate.js`) runs its own package and no other: the source (`tools/cli/src/cli.ts`)
in a checkout, so `pnpm exec iterate` here runs the source, and the build in the published
package, or when `ITERATE_FORCE_BUILT_PACKAGE=1`. It never hands a command to another iterate CLI
of the working folder: git's credential helper and a service run in any folder, and must answer
the same in each. To run a checkout's CLI from elsewhere: `node <checkout>/core/lib/bin/iterate.js`.

## Computer presence

When the CLI daemon connects to a configured mind with its stored sign-in, it
announces this computer at the root as `itx.computer` followed by 16 random
hexadecimal digits. Each mind gets a separate name. The daemon reuses it on
reconnect and restart. Run `iterate daemon status` to see each name and
whether it is live. The optional top-level `gadget` in `host.json` sets
`ITERATE_GADGET` for supervised programs. The daemon chooses its per-mind
address independently.

By default anyone with access to that provider can call `describe()` and `health()`.
The latter returns `{ board: "cli", mounted: true, platform: "darwin" }` on
macOS. The mind can record when the gadget connects and disconnects and who
lent it under `/gadgets/live/<name>`. The provider exposes no hostname, files,
commands or network operations. Other providers have their own permissions.

Each time the kernel loses a pager, the daemon tries once to restore presence
on the same connection, provided the name and local settings still match.
A successful registration gets its own attempt if its pager is lost later.
A transient failure can leave it offline until a fresh authenticated connection.
A configured `computerProvider` needs a fresh local grant and skips this
immediate retry. Revocation or replacement ends the old registration. A
normal token handover retires only the previous connection's grant.

To hide this computer from a mind, add `"announceComputer": false` to that
mind's entry in `$XDG_CONFIG_HOME/iterate/host.json` (default
`~/.config/iterate/host.json`), then run `iterate daemon reload`. For example,

```json
{
  "minds": {
    "work": { "address": "iterate.example.org", "announceComputer": false }
  }
}
```

This setting leaves other configured services running and doesn't erase prior
events. The local names live in `host/computers.json` beside the daemon logs.

### Give one mind a computer capability

Add an absolute path to a trusted local module on that mind's entry.
Run `iterate daemon reload`. The same computer now advertises the ports
you implement. Other minds keep their own settings.

```json
{
  "minds": {
    "work": {
      "address": "iterate.example.org",
      "computerProvider": "/home/me/connection.ts"
    }
  }
}
```

The module runs **inside the daemon with your local permissions**. The CLI
passes the canonical mind address and an abort signal. It supplies no shell,
file access, radio or network port to the mind. Keep the module and its
dependencies under your control. A mind cannot choose the path.

This example shares one diagnostic event, the time this provider started.

```ts
import type { ProviderInterfaces } from "@repos/gadgets/api/gadget.mjs";

export default function computer({ signal }: { mind: string; signal: AbortSignal }) {
  const started = Date.now();
  const health = () => ({ mounted: !signal.aborted, capabilities: ["diagnostics"] });
  const port: Pick<ProviderInterfaces, "diagnostics"> = {
    async diagnostics({ minutes = 10, limit = 50, beforeMS = Date.now() + 1, issuesOnly } = {}) {
      const recent = started >= Date.now() - minutes * 60_000 && started < beforeMS;
      const events = recent && limit > 0 && !issuesOnly ? [{ at: started, event: "started" }] : [];
      return { version: 1, minutes, events };
    },
  };
  return {
    health,
    retain({ ports }: { ports: string[] }) {
      if (ports.length !== 1 || ports[0] !== "diagnostics") return { error: "closed" };
      return { gadget: { ...port, health, close() {} } };
    },
  };
}
```

Use the gadget TypeScript interfaces from your local Gadgets checkout.
Type-only imports disappear at runtime. Return plain objects of functions
as for `iterate provide`. The daemon supplies the board name and platform.
The daemon calls the local module's `retain({ ports })` with one port for
each operation or stream. Only the daemon sees the handle and stream IDs.
Both health results must include the port. Include limits such as the audio
format and maximum packet size in health. To cancel a blocked call, supply
an `AbortSignal` on the handle or port (for example, `tcp.signal`) and abort
it when the grant ends. Without a signal the daemon checks both health
results before each stream operation. A withdrawn stream stays closed even
if the same port becomes available again.

On port withdrawal the daemon calls `stop(id)` once per open stream,
including late opens within the two-second cleanup window. Release the
resource before returning `{ stopped: true }`. If it is already gone, return
`{ error: "closed" }`. An unconfirmed release closes the retained handle.
An explicit stop, completed audio drain or final TCP read retires the ID.

Use the name shown by `iterate daemon status` to call the computer directly,
for example `await itx.computer0123456789abcdef.diagnostics()`. For a stream,
call `await socket.stop()` in a `finally` block after using the socket returned
by `await itx.computer0123456789abcdef.tcp.open(host, port)`.

Implement the local handle's `close()` to release its resources. The daemon
aborts the provider and closes its handles on reload, disconnect, replacement
or shutdown. Node caches imported code. Restart the daemon after editing the
module in place. To revoke all ports, remove `computerProvider` and reload.
The computer returns to presence only. To hide it too, set `announceComputer`
to false in the same change.
