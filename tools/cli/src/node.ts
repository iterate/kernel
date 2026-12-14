// node.ts — ONE NODE CLIENT FOR A MIND, addressed by its control-plane hostname (iterate/mind-api): what
// the `iterate` CLI and scripts use, and the token a home lab dials with (`mindToken`).
// `connectMind` answers the mind's root `itx` over capnweb at `https://<address>/api`: the `mind`
// of the session that the root answers to `authenticate(token)` (iterate/api `ControlPlaneApi`). A
// sign-in finds the mind's issuer by discovery (iterate/oauth `discoverMind`), runs once (the
// loopback code flow with PKCE, or the device flow when the issuer offers it and there is no browser
// here), keeps the session per resource in the CLI's config directory (cli/config.ts, mode 600) and
// refreshes it. A token handed in, or ITERATE_MIND_TOKEN, replaces all of that and is used as it
// stands.
import { hostname } from "node:os";
import { type RpcStub, RpcTarget } from "capnweb";
import { ResponseBodyError } from "oauth4webapi";
import WebSocket from "ws";
import type { ControlPlaneApi, IterateContextApi } from "iterate/api";
import { type DiscoveredMind, discoverMind } from "iterate/oauth";
import { isCodingAgent } from "./coding-agent.ts";
import {
  readSession,
  removeSession,
  withSessionsLock,
  writeSession,
  type StoredSession,
} from "./config.ts";
import { loginFlowFor, type LoginFlow } from "./device-login/flow.ts";
import { deviceLogin, showsColors } from "./device-login/index.ts";
import { oauthLogin, refreshOAuthSession } from "./oauth.ts";
import { openPageCommand } from "./open-page.ts";
import {
  createReconnectingRpcSession,
  type ReconnectingRpcOptions,
} from "iterate/reconnecting-rpc";
import {
  mindAddressOf,
  mindApiUrlOf,
  ownSandboxOf,
  SANDBOX_SESSION_REFUSED_HEADER,
  sandboxSessionRefusal,
} from "iterate/mind-api";

/** What `iterate provide --json` prints, one per line: parse each line with it. */
export { ProvideState } from "./provide-state.ts";

/** A local program's connection to `iterate daemon`, which holds this computer's one connection
 *  to a mind (cli/daemon.ts): lend the mind a capability, and reach the mind's `itx`. */
export { connectDaemon, type DaemonConnection } from "./daemon-client.ts";
export type { DaemonStatus } from "./daemon.ts";

/** Where a line for the person goes: stderr, so stdout stays a command's answer. */
const printToStderr = (line: string) => console.error(line);

/** A TYPED ADDRESS AS A MIND'S (iterate/mind-api `mindAddressOf`: lowercased, a scheme, a
 *  path and a trailing dot dropped, `example.com` read as `iterate.example.com`), or an error
 *  that says why it is none. A command, a script and the home lab read what a person typed
 *  here, ONCE. Every other function of this file takes the address that this answers, as it is:
 *  a session is stored and found under it, and a bearer is sent to it and to no other host. */
export function addressOf(typed: string): string {
  const parsed = mindAddressOf(typed);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed.address;
}

/** THE MIND AT `address`, as discovery finds it (iterate/oauth `discoverMind`), or an error that
 *  says why it found none. The address is taken as it is: `addressOf` reads what a person typed. */
export async function discoveredMind(address: string): Promise<DiscoveredMind> {
  const found = await discoverMind(address);
  if ("error" in found) throw new Error(found.error);
  return found;
}

/** How a sign-in reaches the person: the flow (cli/device-login/flow.ts `loginFlowFor` when not
 *  given), where its lines go, and how a browser opens the authorization URL. */
export type SignInOptions = {
  flow?: LoginFlow;
  print?: (line: string) => void;
  openBrowser?: (url: URL) => void | Promise<void>;
  /** A page that leads to the issuer's own page (cli/oauth.ts `oauthLogin`, cli/device-login
   *  `deviceLogin`): a new mind's first sign-in, which adds the owner's first passkey on the way. */
  through?: (issuerPage: string) => string;
  /** The browser flow: where the browser goes on after the sign-in, and how long it may take. */
  then?: string;
  waitMs?: number;
};

/** SIGN IN to `mind`'s issuer for `resource` and store the session. The device flow when it is
 *  the flow for this process and the issuer offers it; else the loopback flow, whose URL is printed
 *  (an agent, or `ITERATE_SKIP_BROWSER_OPEN=1`, opens it itself). */
export async function signInToMind(
  mind: DiscoveredMind,
  resource: string,
  options: SignInOptions = {},
): Promise<StoredSession> {
  const print = options.print || printToStderr;
  const flow = options.flow || loginFlowFor({ env: process.env, platform: process.platform });
  const device = flow === "device" && Boolean(mind.endpoints.deviceAuthorization);
  print(`Signing in to ${mind.address} at ${new URL(mind.issuer).host}...`);
  const session = device
    ? await deviceLogin({
        mind,
        resource,
        deviceName: `iterate CLI on ${hostname()}`,
        print,
        colors: showsColors(process.stderr.isTTY, process.env),
        screen: process.stderr,
        through: options.through,
      })
    : await oauthLogin({
        mind,
        resource,
        openBrowser: options.openBrowser || ((url) => openForSignIn(url, print)),
        through: options.through,
        then: options.then,
        waitMs: options.waitMs,
      });
  writeSession(resource, session);
  return session;
}

/** The authorization URL, printed, and opened in this computer's browser unless a coding agent
 *  runs this process or `ITERATE_SKIP_BROWSER_OPEN=1`. */
export async function openForSignIn(url: URL, print: (line: string) => void) {
  // checked first: a page that is refused is neither opened nor offered to the person to open
  const { command, args } = openPageCommand(url, process.platform);
  print(`\nOpen this page to sign in:\n\n  ${url.href}\n`);
  if (isCodingAgent(process.env) || process.env.ITERATE_SKIP_BROWSER_OPEN === "1") return;
  const { execFile } = await import("node:child_process");
  execFile(command, args, (error) => {
    if (error) print(`Could not open a browser (${error.message}): open the URL above yourself.`);
  });
}

/** A LIVE BEARER FOR `resource` of the mind at `address` (as it is: `addressOf` reads what a
 *  person typed): `token`, else ITERATE_MIND_TOKEN,
 *  else the stored session, refreshed when it ends within the minute, or within `leastLeftMs`
 *  for a caller that needs more of it (cli/git.ts). With none, or one the issuer
 *  refuses to refresh, a sign-in when `signIn` allows it; else an error that says how to sign in. */
export async function mindToken(input: {
  address: string;
  resource: string;
  token?: string;
  /** false: never sign in, fail instead (a script, the smoke check) */
  signIn?: SignInOptions | false;
  leastLeftMs?: number;
  /** A daemon's explicitly selected session store. Never borrow an ambient bearer. */
  configDir?: string;
}): Promise<string> {
  const fixed = input.token || (!input.configDir && process.env.ITERATE_MIND_TOKEN?.trim());
  if (fixed) return fixed;
  const { resource } = input;
  const endsSoon = (session: StoredSession) => endsWithin(session, input.leastLeftMs ?? 60_000);
  const stored = readSession(resource, input.configDir);
  if (stored && !endsSoon(stored)) return stored.token;
  if (stored?.refreshToken) {
    // ONE AT A TIME (cli/config.ts `withSessionsLock`), and the file is read again inside: a
    // process that waited finds the sign-in that the first one renewed, or finds none that can
    // be renewed (null: the sign-in below).
    const token = await withSessionsLock(async () => {
      const now = readSession(resource, input.configDir);
      if (now && !endsSoon(now)) return now.token;
      if (!now?.refreshToken) return null;
      try {
        const refreshed = await refreshOAuthSession({ resource, session: now });
        writeSession(resource, refreshed, input.configDir);
        return refreshed.token;
      } catch (error) {
        // Only the issuer's `invalid_grant` or `invalid_client` says the stored sign-in is gone
        // (the grant ended, or the mind was reinstalled and no longer knows this OAuth client),
        // and then nothing stored is worth keeping (cli/oauth.ts `tokenResponse` carries the
        // issuer's error as the cause). A timeout or a 5xx is passing: the session stays, and the
        // caller hears of the failure. Still under the lock, so the session removed is the one
        // whose refresh was refused, never one that another process stored since.
        const refusal = error instanceof Error ? error.cause : undefined;
        const ended =
          refusal instanceof ResponseBodyError &&
          (refusal.error === "invalid_grant" || refusal.error === "invalid_client");
        if (!ended) throw error;
        removeSession(resource, input.configDir);
        if (input.signIn === false || input.configDir) throw error;
        return null;
      }
    }, input.configDir);
    if (token) return token;
  }
  if (input.signIn === false || input.configDir)
    throw new Error(`Not signed in to ${input.address}. Run \`iterate login ${input.address}\`.`);
  const mind = await discoveredMind(input.address);
  return (await signInToMind(mind, resource, input.signIn)).token;
}

const endsWithin = (session: StoredSession, ms: number) => {
  if (!session.expiresAt) return false;
  const expiresAt = Date.parse(session.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= Date.now() + ms;
};

class ApiPeer extends RpcTarget {
  itxLivenessProbe() {
    return true;
  }
}

/** The mind's root context, as capnweb hands it: pipelined, and disposable. */
export type MindItx = RpcStub<IterateContextApi>;

/** One connection to a mind's API, which outlives its socket: dispose it to close every capability
 *  and its socket. When the socket drops it dials again (iterate/reconnecting-rpc, the one reconnect
 *  path that a page uses too), and when its sign-in ends (1008) it renews the token (`mindToken`, the
 *  stored session's refresh, which the mind checks against membership) and dials with it.
 *  Operations are never retried: replaying a script could duplicate its effects. A call in flight
 *  when the socket drops fails; a call made while it dials again waits for the new session. A
 *  capability that a call answered is its session's, and goes with it: take it again after a drop. */
export type MindConnection = Disposable & {
  /** the mind's address */
  address: string;
  itx: MindItx;
  /** the connection's end for good: its sign-in ended and could not be renewed, or it was disposed */
  closed: Promise<{ code: number; reason: string }>;
};

/** CONNECT TO THE MIND AT `address`, its control-plane hostname as it is (`addressOf` reads what a
 *  person typed, before this): a bearer for its API (`mindToken`), a WebSocket to
 *  `https://<address>/api`, and on its root `authenticate(token).mind`, the mind's `itx` as the
 *  token's member. The token goes in that call and in no header: the boundary ends the session
 *  and checks it there. A refused token fails the first connection, before this answers. The line
 *  is asked on a beat (`itxLivenessProbe`), and one that stops answering is dialled again. */
// Explicit return type keeps declaration emit from expanding capnweb's recursive mapped types.
export async function connectMind(input: {
  address: string;
  token?: string;
  signIn?: SignInOptions | false;
  /** The daemon and standalone lends own reconnects and must see each socket end. */
  reconnect?: boolean;
  configDir?: string;
  /** the socket's class — a test's, which sees where the socket goes; `ws` otherwise */
  WebSocketImpl?: typeof WebSocket;
}): Promise<MindConnection> {
  const { address } = input;
  const resource = mindApiUrlOf(address);
  // In a sandbox of this mind, with no token named, no token goes: the sandbox's egress serves the
  // API as the sandbox's own context (iterate/mind-api `ownSandboxOf`). No sign-in is tried there.
  const sandbox = input.token || input.configDir ? null : ownSandboxOf(process.env, address);
  const tokenNow = (signIn: SignInOptions | false | undefined) =>
    sandbox ? undefined : mindToken({ address, resource, token: input.token, signIn, configDir: input.configDir });
  // the first sign-in, when one is needed, comes before the socket; a renewal never signs in
  let token = await tokenNow(input.signIn);
  // A sandbox's refused upgrade says why: its 401 is no call to sign in.
  let refuse: (why: Error) => void = () => {};
  const refused = new Promise<never>((_, reject) => (refuse = reject));
  refused.catch(() => {});
  const Socket = input.WebSocketImpl || WebSocket;
  class SessionSocket extends Socket {
    constructor(url: string) {
      super(url);
      if (sandbox)
        this.once("unexpected-response", (_request, response) => {
          refuse(
            new Error(
              sandboxSessionRefusal({
                sandbox,
                address,
                status: response.statusCode,
                why: response.headers[SANDBOX_SESSION_REFUSED_HEADER],
              }),
            ),
          );
          this.terminate();
        });
      // The transport surfaces failures through RPC and the close; ws also emits an EventEmitter error.
      this.on("error", () => {});
    }
  }
  let end: (why: { code: number; reason: string }) => void = () => {};
  const closed = new Promise<{ code: number; reason: string }>((resolve) => (end = resolve));
  const ready = Promise.withResolvers<void>();
  const controller = createReconnectingRpcSession({
    reconnect: input.reconnect,
    onSession: () => ready.resolve(),
    url: resource.replace(/^http/, "ws"),
    localMain: new ApiPeer(),
    WebSocketImpl: SessionSocket as unknown as NonNullable<ReconnectingRpcOptions["WebSocketImpl"]>,
    enter: (rpc) => {
      const authenticating = (rpc as RpcStub<ControlPlaneApi>).authenticate(token);
      return { main: authenticating.mind, verify: Promise.resolve(authenticating) };
    },
    heartbeat: (rpc) => (rpc as RpcStub<{ itxLivenessProbe(): true }>).itxLivenessProbe(),
    // the token's end: the stored session's refresh, and a dial with the new token
    onAuthEnded: input.reconnect === false ? undefined : async () => {
      if (sandbox) return true;
      const renewed = await tokenNow(false)?.catch(() => null);
      if (!renewed || renewed === token) return false;
      token = renewed;
      return true;
    },
    onStateChange: ({ state, detail, code }) => {
      if (state === "auth-ended") end({ code: code ?? 1008, reason: detail });
      else if (state === "closed") end({ code: code ?? 1000, reason: detail || "closed" });
    },
  });
  const itx = controller.itx as MindItx;
  try {
    // the first connection proves the socket and the token
    // whenOpen allows pipelining before authentication. Don't publish an unverified session.
    await Promise.race([
      Promise.all([controller.session.whenOpen(), ready.promise]),
      refused,
      closed.then(({ reason }) => { throw new Error(reason); }),
    ]);
    return {
      address,
      itx: input.reconnect === false ? controller.getRawMain() as MindItx : itx,
      closed,
      [Symbol.dispose]() {
        controller.dispose();
      },
    };
  } catch (error) {
    controller.dispose();
    throw error;
  }
}
