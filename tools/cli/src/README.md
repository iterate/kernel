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

## Install a mind

See [INSTALL.md](../../../INSTALL.md) for installing and deploying a mind into your Cloudflare account.

## Recover an owner

`iterate recover --domain <domain> --owner <email>` is for an owner who has no passkey left. The
mind itself has no way back for an owner: whoever holds an owner's mailbox must not hold the
mind. So the proof is the mind's Cloudflare account, as it is for a deploy. Its code is
[recover.ts](recover.ts).

The command signs in to Cloudflare and asks for only what recovery needs: it reads the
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
