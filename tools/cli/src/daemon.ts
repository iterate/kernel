// daemon.ts — `iterate daemon`: ONE PROCESS ON A COMPUTER THAT HOLDS THE CONNECTION TO A MIND, and a
// server on localhost where every other local program reaches the mind through it. A bridge for a
// coding agent's CLI (Claude Code, Codex, agy, Grok, OpenCode), a desktop app or a script connects
// to `ws://127.0.0.1:<port>` over capnweb, and makes no connection to the mind of its own:
//
//   provide(name, target)  lends the program's own capability to the mind as `itx.<name>`, over
//                          every connection the daemon makes, until the program goes away
//   itx()                  the mind's root context, over the daemon's connection
//   status()               the minds, their connections, the programs and their lends
//
// The same code on Linux and macOS: Node's `http` and `ws`, one file in the CLI's config folder
// (`daemon.json`: pid, port and the token), supervised by the OS. A program
// finds the daemon by that file (daemon-client.ts `connectDaemon`).
//
// WHO MAY CONNECT: whoever can read `daemon.json` (mode 600: this computer's user), which is who
// can read the stored sign-in beside it. The port alone opens nothing: the session's first call is
// `authenticate(token)`, and a request that a browser's page made (it carries `Origin`) is refused
// before that. The daemon acts as the sign-in's person, so a program that connects does too.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newWebSocketRpcSession, RpcTarget, RpcStub } from "capnweb";
import type { GadgetPresentation } from "iterate/api";
import { watchRegistration } from "iterate/reconnecting-rpc";
import { errorCode, gadgetKind, gadgetPresentation, withTimeout } from "iterate/lib";
import { WebSocketServer } from "ws";
import type { Supervisor } from "./supervisor.ts";
import type { MindConnection, MindItx } from "./node.ts";
import { createComputer } from "./computer.ts";
import { withFileLock, writePrivateJson } from "./config.ts";
import { DAEMON_FILE, type DaemonFile, readDaemonFile, runningDaemon } from "./daemon-client.ts";

/** A capability's name: `itx.<name>`, dotted segments allowed (`beelink.codex`), as provide.ts. */
export const NAME = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)*$/;

export type LendOptions = { description?: string; typescript?: string; mind?: string; context?: string; gadget?: string; presentation?: GadgetPresentation };
export type Control = "reload" | "restart" | "run-job" | "wake";
export type HostControl = {
  status(sample?: boolean): Promise<ReturnType<Supervisor["status"]>> | ReturnType<Supervisor["status"]>;
  control(action: Control, name?: string): Promise<void>;
  onReconnect?: () => void;
};

/** What `status()` answers. */
export type DaemonStatus = {
  pid: number;
  port: number;
  version: string;
  mind: string;
  startedAt: string;
  minds: {
    address: string;
    state: "connecting" | "connected" | "reconnecting";
    since: string;
    lastFailure?: string;
  }[];
  clients: { id: number; name: string; pid?: number }[];
  children?: ReturnType<Supervisor["status"]>;
  lends: { mind: string; context: string; name: string; client: string; live: boolean; error?: string }[];
};

/** What a program gets after `authenticate`. */
export interface DaemonSessionApi {
  status(options?: { sample?: boolean }): Promise<DaemonStatus> | DaemonStatus;
  control(action: Control, name?: string): Promise<void>;
  /** The root context of `mind` (the daemon's own mind when none is named), over the connection
   *  that is up now, waited for when none is. It lives as long as that connection: ask for it at
   *  each use and keep no copy, since the daemon replaces its connection before a sign-in ends. */
  itx(mind?: string): Promise<MindItx>;
  /** Lend `target` to the mind as `itx.<name>`, now and over every later connection. The newest
   *  lend of a name wins. It ends when its answer is disposed of or this program's socket closes. */
  provide(
    name: string,
    target: RpcStub<RpcTarget>,
    options?: LendOptions & { factory?: boolean },
  ): Promise<Disposable>;
}

/** The root of a local session: nothing but the way in. */
export interface DaemonApi {
  authenticate(token: string, client?: { name?: string; pid?: number }): DaemonSessionApi;
}

/** How long a call waits for a connection to the mind before it fails. */
const CONNECTION_WAIT_MS = 30_000;
/** How long a replaced connection stays open for the calls already on it (the mind closes it at
 *  the hour anyway). */
const RETIRE_AFTER_MS = 30_000;
/** As provide.ts `renewBeforeMs`: under a minute, so that the stored sign-in counts as ending and
 *  is refreshed; by chance, so that two programs on one sign-in do not renew in the same moment. */
const renewBeforeMs = () => 20_000 + Math.floor(Math.random() * 35_000);

type Lend = {
  key: string;
  mind: string;
  name: string;
  context: string;
  description?: string;
  typescript?: string;
  gadget?: string;
  presentation?: GadgetPresentation;
  renewal?: { replaced: boolean };
  factory?: boolean;
  revoke?: () => void;
  pagerLost?: boolean;
  recovery?: Promise<unknown>;
  error?: string;
  target: RpcStub<RpcTarget>;
  client: Client;
  /** the mind's handle of this lend, for each connection it is lent over */
  handles: Map<MindConnection, Disposable & { retire(): void }>;
};
type Client = { id: number; name: string; pid?: number; lends: Set<Lend> };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const quietly = (fn: () => void) => {
  try {
    fn();
  } catch {
    // already gone: a stub of a closed connection, a file removed
  }
};

export type Daemon = {
  file: DaemonFile;
  /** resolves when the daemon has stopped */
  stopped: Promise<void>;
  stop(): void;
};

/** START THE DAEMON: listen on localhost, write `daemon.json`, connect to `mind`. It answers once
 *  the server listens. The connection to a mind is made in the background and made again for as
 *  long as the daemon runs (1 s, doubling, at most 60 s): a daemon that starts with no network, or
 *  before anyone signed in, comes up when it can. The daemon never signs in by itself. */
type DaemonOptions = {
  /** the default mind's address, as node.ts `addressOf` answers it */
  mind: string;
  /** a connection to a mind, never one that asks a person to sign in */
  connect: (address: string) => Promise<MindConnection>;
  /** when the sign-in of the connection made last ends, as epoch ms (provide.ts THE HANDOVER) */
  endsAt?: (address: string) => number | undefined;
  /** a typed address as a mind's (node.ts `addressOf`), for a call that names a mind */
  addressOf: (typed: string) => string;
  version: string;
  host?: HostControl;
  /** Called only after authentication, once per connection. */
  computer?: (address: string) => string | undefined;
  computerProvider?: (address: string) => string | undefined;
  /** 0, the default: any free port */
  port?: number;
  file?: string;
  log?: (line: string) => void;
  /** a test's: the reconnect delays and the handover's timing */
  timing?: { reconnectMs?: number; renewBeforeMs?: number; retireAfterMs?: number };
};

export function startDaemon(input: DaemonOptions) {
  const path = input.file || DAEMON_FILE;
  return withFileLock(path, () => listen(input, path));
}

async function listen(input: DaemonOptions, path: string): Promise<Daemon> {
  const log = input.log || ((line) => console.error(`${new Date().toISOString()} ${line}`));
  // ONE DAEMON FOR A FILE. A file whose daemon no longer answers is a dead one's (a crash, a
  // reboot: its pid may be another process's by now) and is written over.
  const earlier = await runningDaemon(path);
  if (earlier)
    throw new Error(
      `An iterate daemon already runs here (pid ${earlier.pid}, port ${earlier.port}). Use iterate daemon status.`,
    );
  let stopping = false;

  // ── minds ── one lasting connection for each mind in use
  type Link = {
    address: string;
    live: MindConnection | null;
    pending?: MindConnection;
    computer?: Lend;
    candidate?: Lend;
    computerStopped?: boolean;
    state: "connecting" | "connected" | "reconnecting";
    since: number;
    lastFailure?: string;
    waiters: ((closed?: boolean) => void)[];
  };
  const links = new Map<string, Link>();
  const lends = new Map<string, Lend>();

  // A file provider creates fresh capabilities for each authenticated session. A local
  // endpoint already owns its target and can reuse it without holding the old root.
  const lendOver = async (lend: Lend, connection: MindConnection) => {
    let cancelled = false;
    const link = links.get(lend.mind)!;
    const presence = link.computer === lend && !lend.revoke;
    const recovering = lend.pagerLost || !!lend.recovery;
    const renewal = { replaced: false };
    const bind = async () => {
      const active = () =>
        !cancelled &&
        (lends.get(lend.key) === lend || link.candidate === lend) &&
        (link.live === connection || link.pending === connection);
      // If the existing session is already re-announcing presence, order a
      // token handover after it so the older offer cannot displace the new one.
      if (lend.recovery) await lend.recovery.catch(() => {});
      if (!active()) return;
      const factory = lend.target as unknown as RpcStub<{
        bind(itx: MindItx): Promise<{ target: RpcTarget; lifetime: RpcTarget & { retire(): void } }>;
      }>;
      using binding = lend.factory ? await factory.bind(connection.itx) : undefined;
      using target = binding ? binding.target.dup() : lend.target.dup();
      if (!active()) return;
      const provide = async (offered: typeof target, guarded: boolean) => {
        using context = lend.context === "/" ? connection.itx.dup() : connection.itx.cd(lend.context);
        return await context.provide(`itx.${lend.name}`, offered, {
          description: lend.description,
          typescript: lend.typescript,
          ...(lend.gadget && { gadget: lend.gadget }),
          ...(lend.presentation && { presentation: lend.presentation }),
          ...(guarded && { onlyFromItself: true }),
        });
      };
      if (link.live && link.live !== connection && link.pending === connection) lend.renewal = renewal;
      const handle = await provide(target, !!lend.revoke || !!recovering);
      // Awaiting lendEnded here would keep a disconnected client's capability alive.
      if (!active()) return handle[Symbol.dispose]();
      const lifetime = binding?.lifetime.dup();
      let retired = false;
      let stop: () => void;
      const lease = {
        retire() {
          if (retired) return;
          retired = true;
          stop();
          if (lifetime) void lifetime.retire().catch(() => {});
        },
        [Symbol.dispose]() {
          retired = true;
          quietly(() => lifetime?.[Symbol.dispose]());
          stop();
        },
      };
      // A successful replacement stops new calls on the previous file. The
      // transport and its root remain available until the old connection drains.
      for (const prior of lend.handles.values()) prior.retire();
      lend.handles.set(connection, lease);
      lend.pagerLost = false;
      lend.error = undefined;
      stop = watchRegistration(handle, {
        // Only the daemon's presence can be renewed on this connection. A
        // pending handover, different name or changed local policy takes priority.
        renew: presence ? async () => {
          if (retired || link.live !== connection || (link.pending && link.pending !== connection) ||
              input.computer?.(link.address) !== lend.name || input.computerProvider?.(link.address))
            throw Error("Computer registration changed");
          using offered = lend.target.dup();
          const attempt = provide(offered, true);
          lend.recovery = attempt;
          try {
            return await withTimeout(attempt, CONNECTION_WAIT_MS, "Restoring computer presence");
          } catch (error) {
            void attempt.then(late => quietly(() => late[Symbol.dispose]()), () => {});
            throw error;
          } finally {
            delete lend.recovery;
          }
        } : undefined,
        ended(reason, error) {
          if (retired || lend.handles.get(connection) !== lease) return;
          // A fresh authenticated transport can restore eligible providers.
          // Refusal or replacement must never turn into an unguarded retry.
          if ((reason === "disconnected" && !lend.revoke) ||
              (presence && reason === "lost" && errorCode(error) !== "FORBIDDEN")) {
            lend.handles.delete(connection);
            quietly(() => lease[Symbol.dispose]());
            lend.pagerLost = reason === "lost";
            lend.error = reason;
            return;
          }
          // Our in-flight provide can replace the old handle before returning.
          if (reason === "replaced" && lend.renewal && link.pending !== connection) {
            lend.renewal.replaced = true;
            lease.retire();
          } else {
            if (link.computer === lend && reason !== "lost" && reason !== "disconnected" &&
                !(reason === "replaced" && link.candidate)) {
              // A normal transport renewal must not revive a revoked provider.
              link.computerStopped = true;
              if (link.candidate) {
                endLend(link.candidate);
                link.candidate = undefined;
              }
            }
            endLend(lend);
          }
        },
      });
    };
    try {
      await withTimeout(bind(), CONNECTION_WAIT_MS, `Lending ${lend.name}`);
    } catch (error) {
      if (lend.revoke || recovering || renewal.replaced) endLend(lend);
      throw error;
    } finally {
      if (lend.renewal === renewal) delete lend.renewal;
      cancelled = true;
    }
  };
  const endLend = (lend: Lend) => {
    if (!lend.client.lends.has(lend)) return;
    if (lends.get(lend.key) === lend) lends.delete(lend.key);
    lend.client.lends.delete(lend);
    lend.revoke?.();
    for (const handle of lend.handles.values()) quietly(() => handle[Symbol.dispose]());
    lend.handles.clear();
    quietly(() => lend.target[Symbol.dispose]());
    log(`${lend.client.name} no longer lends itx.${lend.name} to ${lend.mind}`);
  };

  // Use the same registry, renewal and disposal paths as local providers. A
  // reconnect restores this lend once, without creating a second local client.
  const owner: Client = { id: 0, name: "daemon", lends: new Set() };
  const registerComputer = (link: Link, renewing = false) => {
    if (link.computerStopped) return;
    if (link.candidate) {
      endLend(link.candidate);
      link.candidate = undefined;
    }
    let name;
    try {
      name = input.computer?.(link.address);
    } catch (error) {
      log(`Could not identify this computer on ${link.address}: ${messageOf(error)}`);
    }
    const path = name && input.computerProvider?.(link.address);
    if (link.computer?.name === name && !link.computer?.revoke && !path) return;
    const stage = renewing && path && link.computer?.revoke && link.computer.name === name;
    if (!stage) {
      if (link.computer) endLend(link.computer);
      link.computer = undefined;
    }
    if (!name) return;
    const key = JSON.stringify([link.address, "/", name]);
    if (lends.has(key) && !stage) return;
    const { target, revoke } = createComputer(link.address, path, log);
    const lend: Lend = {
      key,
      mind: link.address,
      name,
      context: "/",
      gadget: "cli",
      presentation: { title: "CLI computer", icon: "💻" },
      ...target.describe(),
      target: new RpcStub(target),
      client: owner,
      revoke,
      handles: new Map(),
    };
    owner.lends.add(lend);
    if (stage) return (link.candidate = lend);
    link.computer = lend;
    lends.set(key, lend);
  };

  const retiring = new Map<MindConnection, ReturnType<typeof setTimeout>>();
  const forget = (connection: MindConnection) => {
    clearTimeout(retiring.get(connection));
    retiring.delete(connection);
    const link = links.get(connection.address);
    if (link?.live === connection && !link.pending && link.computer?.revoke) {
      endLend(link.computer);
      link.computer = undefined;
    }
    for (const lend of lends.values()) {
      const lease = lend.handles.get(connection);
      lend.handles.delete(connection);
      if (lease) quietly(() => lease[Symbol.dispose]());
    }
    quietly(() => connection[Symbol.dispose]());
  };
  const open = async (link: Link) => {
    const connection = await input.connect(link.address);
    if (stopping) {
      forget(connection);
      throw new Error("Daemon stopped");
    }
    link.pending = connection;
    const candidate = registerComputer(link, !!link.live);
    if (candidate) {
      // Renew the computer first. A refused renewal must not strand a half-migrated
      // set of services or cancel the previous registration.
      try {
        await lendOver(candidate, connection);
        if (link.candidate !== candidate || !candidate.handles.has(connection))
          throw Error("Computer renewal superseded");
        if (link.computer) endLend(link.computer);
        link.computer = candidate;
        lends.set(candidate.key, candidate);
      } catch (error) {
        endLend(candidate);
        link.pending = undefined;
        forget(connection);
        throw error;
      } finally {
        if (link.candidate === candidate) link.candidate = undefined;
      }
    }
    if (!link.live) {
      link.live = connection;
      for (const waiter of link.waiters.splice(0)) waiter();
    }
    // One bad provider must not take every other service or the mind offline.
    await Promise.all(
      [...lends.values()]
        .filter((l) => l.mind === link.address && l !== candidate)
        .map(async (lend) => {
          try {
            await lendOver(lend, connection);
          } catch (error) {
            lend.error = messageOf(error);
            log(`Could not lend ${lend.name} on ${link.address}: ${lend.error}`);
          }
        }),
    );
    link.pending = undefined;
    if (stopping) {
      forget(connection);
      throw new Error("Daemon stopped");
    }
    link.live = connection;
    let expires;
    try {
      expires = input.endsAt?.(link.address);
    } catch (error) {
      log(`Could not read renewal time for ${link.address}: ${messageOf(error)}`);
    }
    return { connection, endsAt: expires && Number.isFinite(expires) ? expires : undefined };
  };

  const linkOf = (mind?: string): Link => {
    const address = mind ? input.addressOf(mind) : input.mind;
    const known = links.get(address);
    if (known) return known;
    const link: Link = { address, live: null, state: "connecting", since: Date.now(), waiters: [] };
    links.set(address, link);
    const setState = (state: Link["state"], said: string) => {
      link.state = state;
      link.since = Date.now();
      log(said);
    };
    void (async () => {
      for (let wait = input.timing?.reconnectMs ?? 1000; !stopping; ) {
        let upAt: number | undefined;
        try {
          let { connection, endsAt } = await open(link);
          link.lastFailure = undefined;
          upAt = Date.now();
          const reconnected = link.state === "reconnecting";
          setState("connected", `connected to ${address}`);
          if (reconnected) input.host?.onReconnect?.();
          for (const waiter of link.waiters.splice(0)) waiter();
          // THE HANDOVER (provide.ts): a while before the sign-in ends, the next connection is
          // made and every name lent over it, and only then does the old one go. When the next
          // one cannot be made, this one is kept until it closes.
          for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const before = input.timing?.renewBeforeMs ?? renewBeforeMs();
            const why = await Promise.race([
              connection.closed,
              ...(endsAt === undefined
                ? []
                : [
                    new Promise<"renew">((resolve) => {
                      timer = setTimeout(
                        () => resolve("renew"),
                        Math.min(
                          2_147_483_647,
                          Math.max(
                            endsAt! - Date.now() - before,
                            input.timing?.renewBeforeMs === undefined ? 5000 : 1,
                          ),
                        ),
                      );
                    }),
                  ]),
            ]);
            clearTimeout(timer);
            if (stopping) return;
            if (why !== "renew") {
              link.lastFailure = `${why.code}: ${why.reason || "connection closed"}`;
              break;
            }
            const next = await open(link).catch((error: unknown) => {
              log(`could not renew the connection to ${address}: ${messageOf(error)}`);
              return null;
            });
            if (!next) {
              endsAt = undefined;
              continue;
            }
            const old = connection;
            ({ connection, endsAt } = next);
            // the calls already on the old connection end on it
            const drained = () => {
              if (retiring.has(old)) forget(old);
            };
            const retire = setTimeout(drained, input.timing?.retireAfterMs ?? RETIRE_AFTER_MS);
            retiring.set(old, retire);
            retire.unref();
            void old.closed.then(drained, drained);
            log(`renewed the connection to ${address} before its sign-in ended`);
          }
        } catch (error) {
          link.lastFailure = messageOf(error);
        }
        if (link.live) forget(link.live);
        link.live = null;
        if (stopping) return;
        if (upAt !== undefined && Date.now() - upAt >= 60_000) wait = input.timing?.reconnectMs ?? 1000;
        setState(
          "reconnecting",
          `no connection to ${address} (${link.lastFailure}): the next try in ${wait / 1000} s`,
        );
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
        wait = Math.min(60_000, wait * 2);
      }
    })();
    return link;
  };

  /** The connection of `link` that is up, waited for at most CONNECTION_WAIT_MS. */
  const connected = (link: Link): Promise<MindConnection> => {
    if (link.live) return Promise.resolve(link.live);
    return new Promise((resolve, reject) => {
      const waiter = (closed?: boolean) => {
        clearTimeout(timer);
        if (closed) return reject(new Error("Daemon stopped"));
        resolve(link.live!);
      };
      const timer = setTimeout(() => {
        link.waiters = link.waiters.filter((other) => other !== waiter);
        reject(
          new Error(
            `The iterate daemon has no connection to ${link.address}${link.lastFailure ? `: ${link.lastFailure}` : ""}`,
          ),
        );
      }, CONNECTION_WAIT_MS);
      link.waiters.push(waiter);
    });
  };

  // ── the local server ──
  const token = randomBytes(32).toString("base64url");
  const clients = new Set<Client>();
  let clientSeq = 0;
  let file: DaemonFile;

  class Session extends RpcTarget implements DaemonSessionApi {
    #client: Client;
    constructor(client: Client) {
      super();
      this.#client = client;
    }
    async status(options?: { sample?: boolean }): Promise<DaemonStatus> {
      return {
        pid: file.pid,
        port: file.port,
        version: file.version,
        mind: file.mind,
        startedAt: file.startedAt,
        minds: [...links.values()].map((link) => ({
          address: link.address,
          state: link.state,
          since: new Date(link.since).toISOString(),
          lastFailure: link.lastFailure,
        })),
        children: input.host ? await input.host.status(options?.sample) : undefined,
        clients: [...clients].map(({ id, name, pid }) => ({ id, name, pid })),
        lends: [...lends.values()].map((lend) => ({
          mind: lend.mind,
          context: lend.context,
          error: lend.error,
          name: `itx.${lend.name}`,
          client: lend.client.name,
          live: !lend.recovery && lend.handles.has(links.get(lend.mind)!.live!),
        })),
      };
    }
    async control(action: Control, name?: string) {
      if (!input.host) throw new Error("No host configured");
      await input.host.control(action, name);
      if (action === "reload" && !stopping) {
        await Promise.all([...links.values()].map(async link => {
          const connection = link.pending ?? link.live;
          if (!connection) return;
          const old = link.computer;
          if (link.computerStopped) link.computer = undefined;
          link.computerStopped = false;
          registerComputer(link);
          if (link.computer && old !== link.computer) await lendOver(link.computer, connection);
        }));
      }
    }
    async itx(mind?: string): Promise<MindItx> {
      return (await connected(linkOf(mind))).itx.dup();
    }
    async provide(
      name: string,
      target: RpcStub<RpcTarget>,
      options?: LendOptions & { factory?: boolean },
    ): Promise<Disposable> {
      if (typeof name !== "string" || !NAME.test(name))
        throw new Error(
          `${JSON.stringify(name)} is not a capability name: letters and digits starting with a letter, dotted segments allowed (codex, beelink.codex).`,
        );
      const link = linkOf(options?.mind);
      const context = options?.context || "/";
      if (typeof context !== "string" || !context.startsWith("/") || /\s/.test(context))
        throw new Error("Expected an absolute context path");
      const gadget = gadgetKind(options);
      const presentation = gadgetPresentation(options?.presentation, gadget);
      if (gadget && context !== "/") throw new Error("Gadget lends require the root context");
      const key = JSON.stringify([link.address, context, name]);
      const earlier = lends.get(key);
      if (earlier?.client === owner) throw new Error("This computer name belongs to the daemon");
      if (earlier) endLend(earlier); // the newest lend of a name wins, as at the mind
      const client = this.#client;
      const lend: Lend = {
        key,
        mind: link.address,
        name,
        description: options?.description,
        typescript: options?.typescript,
        context,
        gadget,
        presentation,
        factory: options?.factory,
        // the argument's stub ends with this call: the lend keeps its own
        target: target.dup(),
        client,
        handles: new Map(),
      };
      lends.set(key, lend);
      client.lends.add(lend);
      // with no connection now, the name is lent when the next one is made (`open`)
      const current = link.pending ?? link.live;
      if (current)
        await lendOver(lend, current).catch((error: unknown) => {
          endLend(lend);
          throw error;
        });
      log(`${client.name} lends itx.${name} to ${link.address}`);
      return new LendHandle(() => endLend(lend));
    }
  }
  class LendHandle extends RpcTarget {
    #end: () => void;
    constructor(end: () => void) {
      super();
      this.#end = end;
    }
    [Symbol.dispose]() {
      this.#end();
    }
  }
  class Root extends RpcTarget implements DaemonApi {
    #client: Client;
    constructor(client: Client) {
      super();
      this.#client = client;
    }
    authenticate(given: string, client?: { name?: string; pid?: number }): Session {
      const a = Buffer.from(String(given));
      const b = Buffer.from(token);
      if (a.length !== b.length || !timingSafeEqual(a, b))
        throw new Error(`Not the iterate daemon's token: read it from ${path}.`);
      if (typeof client?.name === "string") this.#client.name = client.name.slice(0, 100);
      if (typeof client?.pid === "number") this.#client.pid = client.pid;
      clients.add(this.#client);
      log(`${this.#client.name} connected`);
      return new Session(this.#client);
    }
  }

  const sockets = new WebSocketServer({ noServer: true });
  const server: Server = createServer((_request, response) => {
    response.writeHead(426, { "content-type": "text/plain" });
    response.end("The iterate daemon: connect with a WebSocket (capnweb).\n");
  });
  server.on("upgrade", (request, socket, head) => {
    // A browser sends `Origin` with every WebSocket it opens, and a page of any site can dial
    // localhost: no page gets a session here. A local program sends none.
    if (request.headers.origin !== undefined) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      const client: Client = { id: ++clientSeq, name: "unnamed", lends: new Set() };
      webSocket.on("error", () => {});
      webSocket.once("close", () => {
        // a program that goes away takes its lends with it at once, on every mind
        for (const lend of [...client.lends]) endLend(lend);
        if (clients.delete(client)) log(`${client.name} disconnected`);
      });
      // ws implements the DOM event/send/close interface consumed by capnweb.
      newWebSocketRpcSession(webSocket as unknown as globalThis.WebSocket, new Root(client));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // 127.0.0.1 and nothing else: never a network's interface
    server.listen(input.port ?? 0, "127.0.0.1", resolve);
  });
  file = {
    pid: process.pid,
    port: (server.address() as AddressInfo).port,
    token,
    mind: input.mind,
    version: input.version,
    startedAt: new Date().toISOString(),
  };
  try {
    writePrivateJson(path, file);
  } catch (error) {
    server.close();
    throw error;
  }
  log(`the iterate daemon ${file.version} listens on 127.0.0.1:${file.port} for ${file.mind}`);
  linkOf();

  let markStopped = () => {};
  const stopped = new Promise<void>((resolve) => (markStopped = resolve));
  const stop = () => {
    if (stopping) return;
    stopping = true;
    for (const lend of [...lends.values()]) endLend(lend);
    for (const link of links.values()) {
      for (const waiter of link.waiters.splice(0)) waiter(true);
      if (link.live) forget(link.live);
      if (link.pending) forget(link.pending);
      if (link.candidate) endLend(link.candidate);
    }
    for (const connection of retiring.keys()) forget(connection);
    for (const webSocket of sockets.clients) webSocket.terminate();
    server.close();
    // not another daemon's, which started after this one's file was lost
    if (readDaemonFile(path)?.token === token) rmSync(path, { force: true });
    log("the iterate daemon stopped");
    markStopped();
  };
  return { file, stopped, stop };
}
