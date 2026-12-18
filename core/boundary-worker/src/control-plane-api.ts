import {
  RpcSession,
  WebSocketTransport,
  type RpcStub,
  RpcTarget,
  upgradeWebSocketResponse,
  WebSocketPair,
} from "capnweb";
import { endWhenSilent } from "core-itx/end-when-silent";
import { codedError, isLineGivenUp, withTimeout } from "iterate/lib";
import { proofsFromCaller, redactCredential, type Credential, type Proof } from "iterate/proof";
import {
  EGRESS_GATEWAY_KEY_NAME,
  MIND_EGRESS_GATEWAY_PATH,
  mindApiUrlOf,
  mindProvideConnectResourceOf,
} from "iterate/mind-api";
import { controlPlaneOriginOf, type MindConfig } from "iterate/mind-config";
import { nameInEmail } from "iterate/principal";
import { STACK_KEY_PATH } from "iterate/signed";
import {
  type ApiCaller,
  type AuthService,
  type TokenIdentity,
  type TelemetryService,
  type ControlPlaneSession,
  type EgressGatewayProviders,
  MIND_TAKEN_OVER_CLOSE_CODE,
} from "iterate/workers";
import * as v from "valibot";
import {
  binaryWritesProtocol,
  byteCallsProtocol,
  byteWebSocketTransport,
} from "../../lib/vendor/capnweb/byte-transport.mjs";
import { ApiLink } from "./api-link.ts";
import type { MindTransport } from "./http.ts";
import { type MindApiStub, SessionMind } from "./session-mind.ts";
import { bearerOf, isWebSocketUpgrade, personOf } from "./stamp.ts";

export type ConnectStub = RpcStub<Parameters<ControlPlaneSession["provideExternalMind"]>[0]>;

type ControlPlaneApiHost = {
  auth: Pick<AuthService, "whoIs" | "browserSession" | "fetch" | "mindOfToken">;
  config: Pick<MindConfig, "controlPlaneHostname" | "topology" | "mindId"> &
    Partial<Pick<MindConfig, "zones">>;
  telemetry?: Pick<TelemetryService, "writeMetrics">;
  mind?: Pick<MindTransport, "api" | "fetch" | "linked" | "verifyTicketSession" | "verifyAnonymousSession"> &
    Partial<Pick<MindTransport, "append">>;
  egressGatewayProviders?: Pick<EgressGatewayProviders, "lease">;
  handIn?: (session: ApiSession) => (connect: ConnectStub) => Promise<void>;
  waitUntil?: (work: Promise<unknown>) => void;
};

export type ApiSession = {
  isOpen(): boolean;
  end(why: keyof typeof SESSION_ENDS, detail?: unknown): void;
  onEnd(ended: (why?: keyof typeof SESSION_ENDS, detail?: unknown) => void): void;
};

const COOKIE_SESSION_MS = 60 * 60 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

// Close reasons must stay <= 123 bytes (RFC 6455 §5.5); workerd throws on longer ones.
export const SESSION_ENDS = {
  unauthenticated: { code: 1008, reason: "no call of authenticate in ten seconds" },
  credential: { code: 1008, reason: "the sign-in for this session ended: authenticate again" },
  mind: { code: 1012, reason: "the mind behind this session restarted: connect again" },
  takenOver: { code: MIND_TAKEN_OVER_CLOSE_CODE, reason: "another session handed in this mind" },
  silent: { code: 4000, reason: "the peer went silent: dial again" },
  broken: { code: 1011, reason: "the session broke: connect again" },
} as const;

/** The socket as capnweb sees it: its frames until the session's end, and no close of its own. The session ends
 *  where `end` disposes it, so a page that gave its line up as dead, or whose sign-in ended, keeps every handle until
 *  the mind has ended its lends as drops: a handle that capnweb let go at the socket's close, or at a frame after the
 *  end (the page's own abort), would end its lend as a goodbye first. capnweb's close at its abort is the session's
 *  end, so the socket is closed once: by `end`. */
function capnwebsSideOf(
  server: InstanceType<typeof WebSocketPair>[1],
  session: ApiSession,
  link: () => ApiLink | undefined,
): WebSocket {
  return {
    get readyState() {
      return server.readyState;
    },
    send(data: string | ArrayBuffer) {
      server.send(data);
      link()?.download(data);
    },
    close: () => session.end("broken"),
    addEventListener: (type: string, listener: EventListener) => {
      if (type === "message")
        server.addEventListener(type, (event) => {
          if (!session.isOpen()) return;
          link()?.upload(event.data);
          listener(event);
        });
    },
  } as unknown as WebSocket;
}

export function controlPlaneApiResponse(request: Request, host: ControlPlaneApiHost): Response {
  if (!isWebSocketUpgrade(request))
    return new Response(
      "The control plane's API is a capnweb session over a WebSocket: open this address as one.\n",
      { status: 426, headers: { upgrade: "websocket" } },
    );
  const offered = request.headers.get("Sec-WebSocket-Protocol")?.split(",").map((p) => p.trim());
  const binary = [byteCallsProtocol, binaryWritesProtocol].find((p) => offered?.includes(p));
  if (offered && !binary) return new Response("Unsupported Cap'n Web subprotocol", { status: 400 });
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  if (binary && "binaryType" in server) server.binaryType = "arraybuffer";
  server.accept();
  let link: ApiLink | undefined;
  let over = false;
  let release: ((dropped: boolean) => Promise<void> | void) | undefined;
  let dropped = false;
  const listeners: Parameters<ApiSession["onEnd"]>[0][] = [];
  // Teardown order matters: listeners (clear link) -> release (dispose mind stub) -> close (with our code) -> dispose capnweb.
  const end = (why?: keyof typeof SESSION_ENDS, detail?: unknown) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    silence.stop();
    link?.sample(true);
    let dropping: Promise<void> | void = undefined;
    // the page's own close is answered at once: only what the mind lets go waits for a drop
    if (!why)
      try {
        server.close(1000, "closed");
      } catch {
        // the socket broke: there is no close to answer
      }
    try {
      for (const ended of listeners) ended(why, detail);
      // a sign-in's end is a drop too: its page dials again with a renewed token, and takes back what it lent
      dropping = release?.(dropped || why === "credential");
      if (why) server.close(SESSION_ENDS[why].code, SESSION_ENDS[why].reason);
    } catch (error) {
      console.error({ event: "boundary.api-session-end-failed", error: String(error) });
    } finally {
      // the mind has run a drop before the session's handles go: a handle let go first ends its lend as a goodbye
      if (dropping) {
        const letGo = dropping.finally(() => session[Symbol.dispose]());
        host.waitUntil?.(letGo);
      } else session[Symbol.dispose]();
    }
  };
  const ours: ApiSession = {
    isOpen: () => !over,
    end,
    onEnd: (ended) => void listeners.push(ended),
  };
  const unauthenticated = () => setTimeout(() => end("unauthenticated"), 10_000);
  let timer = unauthenticated();
  const expireAt = (endsAt: number) => {
    clearTimeout(timer);
    if (Number.isFinite(endsAt))
      timer = setTimeout(
        () => end("credential"),
        Math.max(0, Math.min(endsAt - Date.now(), MAX_TIMER_MS)),
      );
  };
  const socket = capnwebsSideOf(server, ours, () => link);
  const wire = binary ? byteWebSocketTransport(socket, binary) : new WebSocketTransport(socket);
  const session = new RpcSession(
    wire,
    new ControlPlaneRpcTarget({
      headers: request.headers,
      auth: host.auth,
      config: host.config,
      mind: host.mind,
      egressGatewayProviders: host.egressGatewayProviders,
      handIn: host.handIn?.(ours),
      authenticating: () => clearTimeout(timer),
      refused: () => {
        if (!over) timer = unauthenticated();
      },
      lent: (key, gadget) => link?.lent(key, gadget),
      authenticated: (authenticated) => {
        if (over) return authenticated.release(dropped);
        release = authenticated.release;
        const telemetry = host.telemetry;
        if (telemetry) {
          link = new ApiLink({ telemetry, mind: host.mind, waitUntil: host.waitUntil });
          void link.probe(ask);
        }
        expireAt(authenticated.endsAt);
      },
      isOpen: ours.isOpen,
      expireAt,
      mindChanged: () => end("mind"),
      credentialEnded: () => end("credential"),
    }),
    {
      onCall({ path }, invoke) {
        if (path.at(-1) !== "itxLivenessProbe") link?.activity();
        return invoke();
      },
    },
  ).getRemoteMain();
  const ask = () => Promise.resolve().then(() =>
    (session as unknown as RpcStub<{ itxLivenessProbe(): void }>).itxLivenessProbe(),
  );
  const silence = endWhenSilent({
    active: () => {
      if (link?.sample()) void link.probe(ask);
    },
    probe: () => {
      if (link) {
        link.sample();
        void link.probe(ask);
      } else void ask().catch(() => {});
    },
    end: (silentMs) => {
      console.info({ event: "boundary.api-session-silent", silentMs });
      end("silent");
    },
  });
  server.addEventListener("message", () => silence.heard());
  server.addEventListener(
    "close",
    (event) => {
      dropped = isLineGivenUp(event.code);
      end();
    },
    { once: true },
  );
  server.addEventListener("error", () => end(), { once: true });
  return upgradeWebSocketResponse(
    client,
    binary ? { headers: { "Sec-WebSocket-Protocol": binary } } : undefined,
  );
}

type RootDeps = Pick<ControlPlaneApiHost, "auth" | "config" | "mind" | "egressGatewayProviders"> & {
  headers: Headers;
  handIn?: (connect: ConnectStub) => Promise<void>;
  authenticating(): void;
  refused(): void;
  lent(key: string, gadget: boolean): void;
  authenticated(session: { endsAt: number; release(dropped: boolean): Promise<void> | void }): void;
  isOpen(): boolean;
  expireAt(endsAt: number): void;
  mindChanged(): void;
  credentialEnded(): void;
};

const EGRESS_LEASE_MS = 30_000;
const TOKEN_END_MARGIN_MS = 5_000;
const MIND_ASKED_EVERY_MS = 10_000;

// Only the whole-mind OAuth branch of whoIs has a member's address and sign-in
// method at the API resource. Keep the binding, never the token.
function memberSignIn({ member, provide, grant, method, principal }: TokenIdentity) {
  if (!member || provide || !grant || (method !== "passkey" && method !== "email")) return;
  if (!principal.actor || !principal.email || principal.kind || principal.impersonatedBy) return;
  return JSON.stringify([grant, method, principal]);
}

class ControlPlaneRpcTarget extends RpcTarget {
  readonly #deps: RootDeps;
  #authenticating = false;
  #signIn?: { binding: string; endsAt: number };
  #renewing = false;

  constructor(deps: RootDeps) {
    super();
    this.#deps = deps;
  }

  itxLivenessProbe(): true {
    return true;
  }

  async about() {
    const { auth, config } = this.#deps;
    const published = await auth.fetch(
      new Request(`${controlPlaneOriginOf(config)}${STACK_KEY_PATH}`),
    );
    return {
      controlPlaneHostname: config.controlPlaneHostname,
      topology: config.topology,
      stackKey: published.ok ? ((await published.json()) as unknown) : null,
    };
  }

  async renew(token: unknown): Promise<boolean> {
    const { auth, config, isOpen, expireAt } = this.#deps;
    const signIn = this.#signIn;
    if (!signIn || this.#renewing || typeof token !== "string" || !token) return false;
    if (!isOpen() || Date.now() >= signIn.endsAt) return false;
    this.#renewing = true;
    try {
      const identity = await auth.whoIs(token, mindApiUrlOf(config.controlPlaneHostname));
      if (!identity || memberSignIn(identity) !== signIn.binding) return false;
      const endsAt = identity.expiresAt * 1000;
      if (!Number.isFinite(endsAt) || endsAt <= signIn.endsAt) return false;
      if (!isOpen() || Date.now() >= signIn.endsAt) return false;
      expireAt(endsAt);
      signIn.endsAt = endsAt;
      return true;
    } catch {
      // An auth error may contain the token. Leave the old deadline in force.
      return false;
    } finally {
      this.#renewing = false;
    }
  }

  async authenticate(...given: [token?: unknown]) {
    const [raw] = given;
    if (this.#authenticating)
      throw codedError(
        "INVALID_INPUT",
        "this socket has its session: open another socket for another credential",
      );
    let credentials: Credential[] | undefined;
    if (raw !== undefined) {
      if (typeof raw === "string" && raw) {
        credentials = [redactCredential({ scheme: "bearer", token: raw })];
      } else if (
        Array.isArray(raw) &&
        raw.length > 0 &&
        raw.length <= 8 &&
        raw.every((t) => typeof t === "string" && t.length > 0)
      ) {
        credentials = raw.map((token) => redactCredential({ scheme: "bearer", token }));
      } else {
        throw codedError(
          "INVALID_INPUT",
          "authenticate takes a token, an array of tokens, or no argument at all",
        );
      }
    }
    this.#authenticating = true;
    this.#deps.authenticating();
    try {
      const credential = await credentialsOf(this.#deps, credentials);
      if (!credential)
        throw codedError("UNAUTHENTICATED", "no live credential of this mind: sign in again");
      const { mind, handIn, authenticated } = this.#deps;
      if (!credential.who) {
        authenticated({ endsAt: credential.endsAt, release: () => {} });
        return new ControlPlaneSessionRpcTarget(handsInMind(), handIn || noHandInHere);
      }
      if (!mind)
        throw codedError(
          "FORBIDDEN",
          "this socket's request says that it hands in a mind (the header x-iterate-provide-external-mind): only the token of a mind that runs elsewhere opens a session on it",
        );
      if ("providerKey" in credential.who) {
        authenticated({ endsAt: credential.endsAt, release: () => {} });
        return new ControlPlaneSessionRpcTarget(
          providesEgressGateway(),
          providerHandsInNoMind,
          this.#egressLeaseOf(credential.who.providerKey, credential.endsAt),
        );
      }
      const watched = await this.#watchedMind(mind, credential.who);
      authenticated({ endsAt: credential.endsAt, release: watched.release });
      if (credential.binding && Number.isFinite(credential.endsAt))
        this.#signIn = { binding: credential.binding, endsAt: credential.endsAt };
      return new ControlPlaneSessionRpcTarget(watched.mind, mindsOwnCredential);
    } catch (error) {
      this.#authenticating = false;
      this.#deps.refused();
      throw error;
    }
  }

  #egressLeaseOf(key: { id: string; token: string }, endsAt: number) {
    const { auth, config, egressGatewayProviders, credentialEnded } = this.#deps;
    return async (input: unknown) => {
      if (!egressGatewayProviders)
        throw codedError(
          "NO_SERVICE",
          "this stack has no egress gateway: its deploy names none (iterate deploy --egress-gateway <Worker name>)",
        );
      const given = v.safeParse(EgressLeaseInput, input);
      if (!given.success)
        throw codedError(
          "INVALID_INPUT",
          "provideEgressGateway takes nothing, or { link } with the link's id that an earlier call answered",
        );
      const link = (given.success ? given.output : undefined)?.link;
      const lease = (provider: Parameters<EgressGatewayProviders["lease"]>[0]) =>
        withTimeout(egressGatewayProviders.lease(provider), 10_000, "the egress gateway");
      const identity = await auth.whoIs(key.token, mindApiUrlOf(config.controlPlaneHostname));
      if (identity?.provide !== EGRESS_GATEWAY_KEY_NAME) {
        // Refusal before token expiry means a member removed the key; revoke active gateway links.
        if (Date.now() < endsAt - TOKEN_END_MARGIN_MS)
          await lease({ mind: config.mindId, key: key.id, until: 0 }).catch((error) =>
            console.error({ event: "boundary.egress-links-not-ended", error: String(error) }),
          );
        credentialEnded();
        throw codedError("UNAUTHENTICATED", "this key no longer provides the egress gateway");
      }
      const until = Math.min(Date.now() + EGRESS_LEASE_MS, identity.expiresAt * 1000);
      const leased = await lease({ mind: config.mindId, key: key.id, link, until });
      return {
        url: `wss://${config.controlPlaneHostname}${MIND_EGRESS_GATEWAY_PATH}`,
        link: leased.link,
        ticket: leased.ticket,
        until,
      };
    };
  }

  // Workers RPC stubs lack `onRpcBroken`, so poll `sessionLives()` (never a long-lived call,
  // which would keep the mind's invocation alive after stub disposal).
  async #watchedMind(mind: NonNullable<RootDeps["mind"]>, who: ApiCaller) {
    const { mindChanged } = this.#deps;
    try {
      const stub = (await mind.api(who)) as MindApiStub;
      const asked = setInterval(() => {
        Promise.resolve()
          .then(() => stub.sessionLives())
          .catch(mindChanged);
      }, MIND_ASKED_EVERY_MS);
      const mode = "lender" in who ? "key" : "person" in who ? "person" : "member";
      return {
        mind: new SessionMind(stub, (request) => mind.fetch(request), mode, false, this.#deps.lent),
        release: (dropped: boolean) => {
          clearInterval(asked);
          if (!dropped) return void stub[Symbol.dispose]?.();
          return Promise.resolve(stub.sessionDropped())
            .catch(() => {})
            .then(() => stub[Symbol.dispose]?.());
        },
      };
    } catch (refusal) {
      const data = (refusal as { data?: { kind?: unknown; linkOrder?: unknown } } | null)?.data;
      const linkOrder = typeof data?.linkOrder === "number" ? data.linkOrder : undefined;
      // oxlint-disable-next-line iterate/simple-truthiness-check -- 0 is a hand-in number: no link was ever handed in
      if (mind.linked && linkOrder !== undefined) {
        let released = false;
        const back = () => {
          if (!released) mindChanged();
        };
        mind.linked(linkOrder).then(back, back);
        return { mind: { refusal }, release: () => void (released = true) };
      }
      if (data?.kind === "disconnected")
        console.warn({
          event: "boundary.session-asks-on-a-clock",
          why: mind.linked
            ? "the refusal names no hand-in number (data.linkOrder)"
            : "the mind's transport has no linked",
        });
      const askedAgain = setInterval(() => {
        Promise.resolve(mind.api(who)).then(
          (stub) => {
            (stub as MindApiStub)[Symbol.dispose]?.();
            mindChanged();
          },
          () => {},
        );
      }, MIND_ASKED_EVERY_MS);
      return { mind: { refusal }, release: () => clearInterval(askedAgain) };
    }
  }
}

class ControlPlaneSessionRpcTarget extends RpcTarget {
  readonly #mind: SessionMind | { refusal: unknown };
  readonly #handIn: (connect: ConnectStub) => Promise<void>;
  readonly #egressLease: (input: unknown) => Promise<unknown>;

  constructor(
    mind: SessionMind | { refusal: unknown },
    handIn: (connect: ConnectStub) => Promise<void>,
    egressLease: (input: unknown) => Promise<unknown> = noProviderKey,
  ) {
    super();
    this.#mind = mind;
    this.#handIn = handIn;
    this.#egressLease = egressLease;
  }

  get mind() {
    if (this.#mind instanceof SessionMind) return this.#mind;
    throw this.#mind.refusal;
  }

  async provideExternalMind(connect: ConnectStub) {
    await this.#handIn(connect);
  }

  async provideEgressGateway(input?: unknown) {
    return this.#egressLease(input);
  }
}

const EgressLeaseInput = v.optional(
  v.strictObject({ link: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))) }),
);

const ANONYMOUS_SESSION_MS = 60 * 60 * 1000;

function originOf(headers: Headers): string | null {
  const origin = headers.get("origin");
  if (!origin) return null;
  const parsed = URL.parse(origin);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return null;
  return parsed.origin;
}

function originHostOf(headers: Headers): string | null {
  const origin = originOf(headers);
  if (!origin) return null;
  const parsed = URL.parse(origin);
  return parsed?.hostname ? parsed.hostname.toLowerCase() : null;
}

type VerifiedCredential = {
  who?: ApiCaller | { providerKey: { id: string; token: string } };
  endsAt: number;
  binding?: string;
};

async function credentialsOf(
  deps: Pick<RootDeps, "headers" | "auth" | "config" | "mind">,
  credentials: readonly Credential[] | undefined,
): Promise<VerifiedCredential | null> {
  if (!credentials || credentials.length === 0) return await credentialOf(deps, undefined);
  if (credentials.length === 1) {
    const raw = credentials[0]!.exposeSecret();
    return await credentialOf(deps, raw.scheme === "bearer" ? raw.token : undefined);
  }
  const verified = await Promise.all(
    credentials.map((cred) => {
      const raw = cred.exposeSecret();
      return credentialOf(deps, raw.scheme === "bearer" ? raw.token : undefined);
    }),
  );
  if (verified.some((v) => !v?.who || !("person" in v.who))) return null;
  const personCallers = verified.map((v) => ({
    who: v!.who as Extract<ApiCaller, { person: unknown }>,
    endsAt: v!.endsAt,
  }));
  const proofs: Proof[] = [];
  let browserId: string | undefined;
  let primary = personCallers[0]!.who;
  let endsAt = Number.POSITIVE_INFINITY;
  for (const entry of personCallers) {
    if (entry.who.browserId && !browserId) browserId = entry.who.browserId;
    if (entry.who.person && entry.who.person.method !== "anonymous") primary = entry.who;
    if (entry.endsAt < endsAt) endsAt = entry.endsAt;
    proofs.push(...proofsFromCaller({ ...entry.who, endsAt: entry.endsAt }));
  }
  return {
    who: {
      ...primary,
      ...(browserId && { browserId }),
      proofs,
    },
    endsAt,
  };
}

async function credentialOf(
  { headers, auth, config, mind }: Pick<RootDeps, "headers" | "auth" | "config" | "mind">,
  token: string | undefined,
): Promise<VerifiedCredential | null> {
  const bearer = token || bearerOf(headers);
  if (bearer) {
    if (bearer.startsWith("itgs_")) {
      if (!mind?.verifyTicketSession) return null;
      const verified = await mind.verifyTicketSession(bearer);
      if (!verified) return null;
      return {
        who: {
          person: verified.person,
          member: false,
          via: originHostOf(headers),
          ticket: verified.ticket,
        },
        endsAt: Number.POSITIVE_INFINITY,
      };
    }
    if (bearer.startsWith("itan_")) {
      if (!mind?.verifyAnonymousSession) return null;
      const verified = await mind.verifyAnonymousSession(bearer);
      if (!verified) return null;
      const originHost = originHostOf(headers);
      if (originHost && originHost !== verified.via) return null;
      return {
        who: {
          person: verified.person,
          member: false,
          via: verified.via,
          browserId: verified.browserId,
        },
        endsAt: verified.endsAt,
      };
    }
    const identity = await auth.whoIs(bearer, mindApiUrlOf(config.controlPlaneHostname));
    if (identity?.provide === EGRESS_GATEWAY_KEY_NAME)
      return {
        who: { providerKey: { id: identity.grant, token: bearer } },
        endsAt: identity.expiresAt * 1000,
      };
    if (identity?.provide)
      return {
        who: {
          lender: {
            actor: identity.principal.actor,
            key: identity.grant,
            provide: identity.provide,
            approvedBy: identity.approvedBy,
          },
        },
        endsAt: identity.expiresAt * 1000,
      };
    if (identity)
      return {
        who: { principal: identity.principal, grant: identity.grant },
        binding: memberSignIn(identity),
        endsAt: identity.expiresAt * 1000,
      };
    const provider = await auth.whoIs(
      bearer,
      mindProvideConnectResourceOf(config.controlPlaneHostname),
    );
    if (provider) return { endsAt: provider.expiresAt * 1000 };
    if (/^[^:\s]+:[^:\s]+:[^:\s]+$/.test(bearer)) {
      const meld = await auth.mindOfToken(bearer);
      if (meld) {
        return {
          who: {
            person: personOf(meld.principal.actor, "", meld.principal.hostname, "mind", {
              id: meld.principal.actor,
              hostname: meld.principal.hostname,
              userId: meld.principal.actor,
            }),
            member: false,
            via: null,
          },
          endsAt: meld.expiresAt * 1000,
        };
      }
    }
    // A host-scoped OAuth token (`resource = https://<app-host>`, `scope = identity`) is bound to
    // the WebSocket's Origin and opens `PersonRoot` — never whole-mind `itx`, even for a member.
    const origin = originOf(headers);
    if (origin && origin !== controlPlaneOriginOf(config)) {
      const hostIdentity = await auth.whoIs(bearer, origin);
      if (hostIdentity && hostIdentity.method && !hostIdentity.provide) {
        const person = personOf(
          hostIdentity.principal.actor,
          hostIdentity.principal.email || "",
          hostIdentity.name || nameInEmail(hostIdentity.principal.email || ""),
          hostIdentity.method,
          hostIdentity.mind,
        );
        const via = originHostOf(headers);
        const zones =
          config.zones && config.zones.length > 0
            ? config.zones
            : [config.controlPlaneHostname.replace(/^iterate\./i, "")];
        const isOwnMindHost = Boolean(
          via &&
            zones.some((z) => {
              const zone = z.toLowerCase();
              return via === zone || via.endsWith(`.${zone}`);
            }),
        );
        return {
          who: {
            person,
            // External Clerk-mode origins never inherit member authority on PersonRoot.
            member: isOwnMindHost ? hostIdentity.member : false,
            via,
          },
          endsAt: hostIdentity.expiresAt * 1000,
        };
      }
    }
    return null;
  }
  // Never fall back to cookie if Authorization is present; require exact control-plane Origin for cookies.
  if (headers.has("authorization")) return null;
  if (headers.get("origin") === controlPlaneOriginOf(config) && headers.get("cookie")) {
    const session = await auth.browserSession(headers.get("cookie"));
    if (session?.member) {
      return {
        who: { principal: { actor: session.userId, email: session.email } },
        endsAt: Math.min(session.expiresAt * 1000, Date.now() + COOKIE_SESSION_MS),
      };
    }
    if (session) return null;
  }
  // True anonymous connection (cross-origin or unauthenticated): zero D1 rows, zero guest sessions,
  // and `via: null` so an unverified Origin header is never trusted.
  return {
    who: { person: null, member: false, via: null },
    endsAt: Date.now() + ANONYMOUS_SESSION_MS,
  };
}

const reject =
  (code: Parameters<typeof codedError>[0], message: string): (() => Promise<never>) =>
  () =>
    Promise.reject(codedError(code, message));

const handsInMind = () => ({
  refusal: codedError(
    "FORBIDDEN",
    "this token hands in a mind that runs elsewhere, and reaches nothing of the mind: call provideExternalMind",
  ),
});
const providesEgressGateway = () => ({
  refusal: codedError(
    "FORBIDDEN",
    "this key provides the egress gateway its way out, and reaches nothing of the mind: call provideEgressGateway",
  ),
});
const providerHandsInNoMind = reject(
  "FORBIDDEN",
  "this key provides the egress gateway, and hands in no mind",
);
const noProviderKey = reject(
  "FORBIDDEN",
  "provideEgressGateway takes the token of a key that a member allowed for the name egressGateway",
);
const mindsOwnCredential = reject(
  "FORBIDDEN",
  "this credential reaches the mind and hands in none: provideExternalMind takes the token of a mind that runs elsewhere",
);
const noHandInHere = reject(
  "INVALID_INPUT",
  "a mind hands itself in on a socket whose request says so, with the header x-iterate-provide-external-mind, and to a stack whose mind runs elsewhere",
);
