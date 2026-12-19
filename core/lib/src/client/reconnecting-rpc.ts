// Single canonical reconnecting Cap'n Web WebSocket session for browsers (`https://iterate.<domain>/sdk.js`).
import { newWebSocketRpcSession } from "capnweb";
import { ITX_LINE_GIVEN_UP, ITX_SILENCE } from "../lib.ts";

export const QUICK_WAITS_MS = [0, 250, 500, 1000, 2000, 4000, 8000] as const;
export const SLOW_WAIT_MS = 15_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
// The kernel gives a peer answerWithinMs to answer a call and answerWithinMs more to answer its probe before it
// ends the peer's session. A page asks its line every half of answerWithinMs, and an ask unanswered for that long
// fails the line, so a page finds a dead line within answerWithinMs, before the kernel can let it go. Only an answer
// counts: frames that still arrive say nothing of the way out.
export const ASK_LINE_EVERY_MS = ITX_SILENCE.answerWithinMs / 2;
export const SIGN_IN_ENDED = 1008;

export const ITX_SESSION = Symbol.for("iterate.itx-session");
export const PAGE_SOCKETS = Symbol.for("iterate.page-sockets");
export const CONTEXT_META = Symbol.for("iterate.context-meta");
export const ITX_RAW_STUB = Symbol.for("iterate.itx-raw-stub");

export type ConnectionStateName = "opening" | "open" | "reconnecting" | "unreachable" | "error" | "closed";
export interface ConnectionSnapshot { readonly epoch: number; readonly state: ConnectionStateName; readonly error?: string; }
export interface ItxSessionHandle {
  get(): ConnectionSnapshot;
  subscribe(fn: () => void): () => void;
  watch(fn: () => void): () => void;
  probe(): void;
  whenOpen(): Promise<unknown>;
}
export interface ContextMeta { session: ItxSessionHandle; itx: unknown; path: string; }

type RpcStep = { kind: "get"; prop: string | symbol } | { kind: "call"; args: unknown[] };
type Timer = ReturnType<typeof setTimeout> | null;
type WebSocketLike = {
  readyState: number;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev?: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev?: unknown) => void): void;
};
type WebSocketCtorLike = { new (url: string): WebSocketLike; OPEN: number; CONNECTING: number; };

export interface ReconnectingRpcOptions {
  /** External supervisors that replace all session-scoped capabilities on disconnect. */
  reconnect?: boolean;
  url: string | (() => string);
  localMain?: unknown;
  enter?: (rpc: unknown, ctx: { attempt: number; epoch: number }) => unknown | Promise<unknown>;
  heartbeat?: (rpc: unknown) => Promise<unknown>;
  onSession?: (itx: unknown, epoch: number) => unknown | Promise<unknown>;
  onDisconnect?: () => void;
  onStateChange?: (info: {
    state: string; epoch: number; attempt: number; detail: string; code?: number; signIn?: boolean; status?: number;
  }) => void;
  onError?: (err: unknown) => void;
  onAuthEnded?: (info: { code?: number; reason?: string }) => boolean | Promise<boolean>;
  signedOut?: () =>
    | boolean
    | { signIn?: boolean; status?: number; detail?: string }
    | Promise<boolean | { signIn?: boolean; status?: number; detail?: string }>;
  now?: () => number;
  handshakeTimeoutMs?: number;
  quickWaitsMs?: readonly number[];
  slowWaitMs?: number;
  WebSocketImpl?: WebSocketCtorLike;
  createRpcSession?: (ws: WebSocketLike, localMain?: unknown) => unknown;
}

export interface ReconnectingRpcController {
  itx: unknown;
  session: ItxSessionHandle;
  getState(): { state: string; epoch: number; attempt: number; sessionGood: boolean; error?: string };
  getSession(): unknown;
  getRawMain(): unknown;
  retry(): void;
  dispose(): void;
  [Symbol.dispose](): void;
}

const isObj = (v: unknown): v is object => Boolean(v && (typeof v === "object" || typeof v === "function"));
const quietly = (fn: () => void) => { try { fn(); } catch {} };
const globalSlot = <T>(scope: unknown, sym: symbol, init: () => T): T =>
  ((scope as Record<symbol, T | undefined>)[sym] ??= init());

const contextMetaMap = () => globalSlot(globalThis, CONTEXT_META, () => new WeakMap<object, ContextMeta>());
export const contextMetaOf = (stub: unknown): ContextMeta | null => (isObj(stub) ? contextMetaMap().get(stub) ?? null : null);
export function setContextMeta<T>(stub: T, meta: ContextMeta): T {
  if (meta && isObj(stub)) contextMetaMap().set(stub, meta);
  return stub;
}
export const pageSockets = (scope: unknown = globalThis): Map<string, unknown> =>
  globalSlot(scope, PAGE_SOCKETS, () => new Map<string, unknown>());

export function itxSessionOf(itx: unknown): ItxSessionHandle {
  const s = isObj(itx) ? (Reflect.get(itx, ITX_SESSION) as ItxSessionHandle | null | undefined) : null;
  if (!s || typeof s.get !== "function" || typeof s.subscribe !== "function" || typeof s.watch !== "function") {
    throw new Error("itxSessionOf requires a stable itx proxy carrying Symbol.for('iterate.itx-session') with get, subscribe, and watch");
  }
  return s;
}

export function errorText(err: unknown): string {
  const rec = err as { message?: unknown; code?: unknown } | null | undefined;
  const message = String(rec?.message ?? err ?? "");
  const code = typeof rec?.code === "string" && rec.code && !message.includes(rec.code) ? rec.code : "";
  return [code, message].filter(Boolean).join(": ") || "failed";
}

const isEnterResult = (val: unknown): val is { main: unknown; verify?: Promise<unknown> } =>
  Boolean(val && typeof val === "object" && "main" in val && ("verify" in val || Object.keys(val).length === 1));

export function createReconnectingRpcSession(options: ReconnectingRpcOptions): ReconnectingRpcController {
  const {
    url, localMain, enter = null, heartbeat = null, onSession, onDisconnect, onStateChange, onError,
    onAuthEnded = null, signedOut = null, now = () => Date.now(),
    handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    quickWaitsMs = QUICK_WAITS_MS, slowWaitMs = SLOW_WAIT_MS,
    WebSocketImpl = globalThis.WebSocket as unknown as WebSocketCtorLike,
    createRpcSession = (ws, local) => newWebSocketRpcSession(ws as unknown as WebSocket, local),
  } = options;

  let disposed = false, epoch = 0, openEpoch = 0, attempt = 0;
  let state: "opening" | "open" | "reconnecting" | "auth-ended" | "closed" = "opening";
  let error: string | null = null, socket: WebSocketLike | null = null, session: unknown = null, main: unknown = null;
  let reconnectTimer: Timer = null, handshakeTimer: Timer = null, askTimer: Timer = null;
  let probeInFlight = false, openedAt = 0, sessionGood = false, authRetryUsed = false;
  let listeners: [string, (ev?: unknown) => void][] | null = null;
  let connection: ConnectionSnapshot = Object.freeze({ epoch: 0, state: "opening" });

  const readers = new Set<() => void>();
  const watchers = new Set<() => void>();
  const waiters = new Set<{ resolve: (m: unknown) => void; reject: (e: unknown) => void }>();

  const clearTimer = (t: Timer): null => { if (t !== null) clearTimeout(t); return null; };
  const isWsOpen = () => !disposed && socket?.readyState === WebSocketImpl.OPEN;

  const endedError = () =>
    disposed || state === "closed"
      ? new Error("Mind socket closed (disposed)")
      : state === "auth-ended"
        ? new Error(`Mind socket auth-ended: ${error || "sign-in ended"}`)
        : null;

  const flushWaiters = () => {
    const err = main ? null : endedError();
    if (!main && !err) return;
    for (const w of [...waiters]) { waiters.delete(w); main ? w.resolve(main) : w.reject(err); }
  };

  const whenOpen = (): Promise<unknown> => {
    if (main) return Promise.resolve(main);
    const err = endedError();
    return err ? Promise.reject(err) : new Promise((resolve, reject) => { waiters.add({ resolve, reject }); });
  };

  const runSteps = async (steps: RpcStep[]): Promise<unknown> => {
    let cur: unknown = main ?? (await whenOpen()), parent: unknown = cur;
    for (const step of steps) {
      if (step.kind === "get") {
        parent = cur;
        cur = Reflect.get(cur as object, step.prop);
      } else {
        if (typeof cur !== "function") {
          throw new TypeError(`itx${steps.map((s) => (s.kind === "get" ? `.${String(s.prop)}` : "()")).join("")} is not a function`);
        }
        cur = parent = Reflect.apply(cur, parent, step.args);
      }
    }
    return await cur;
  };

  const createStub = (steps: RpcStep[], autoStart = false): unknown => {
    const hasCall = steps.some((s) => s.kind === "call");
    let pending: Promise<unknown> | null = null, chained = false;
    const go = () => (hasCall ? (pending ??= runSteps(steps)) : runSteps(steps));
    if (autoStart) queueMicrotask(() => { if (!chained) go().catch(() => {}); });
    const proxy = new Proxy(function liveStub() {}, {
      apply: (_t, _this, args) => { chained = true; return createStub([...steps, { kind: "call", args }], true); },
      get(_t, prop) {
        if (prop === "then") return (ok: unknown, bad: unknown) => go().then(ok as never, bad as never);
        if (prop === "catch") return (bad: unknown) => go().catch(bad as never);
        if (prop === "finally") return (fin: unknown) => go().finally(fin as never);
        if (prop === "toString" || prop === Symbol.toPrimitive) return () => "[itx stub]";
        if (prop === Symbol.dispose) return () => {};
        if (typeof prop === "symbol") return undefined;
        chained = true;
        return createStub([...steps, { kind: "get", prop }]);
      },
    });
    if (steps.length === 2 && steps[0]!.kind === "get" && steps[0]!.prop === "cd" && steps[1]!.kind === "call" && typeof steps[1]!.args[0] === "string") {
      setContextMeta(proxy, { session: itxSession, itx, path: steps[1]!.args[0] });
    }
    return proxy;
  };

  const itxSession: ItxSessionHandle = {
    get: () => connection,
    subscribe: (fn) => (readers.add(fn), () => readers.delete(fn)),
    watch: (fn) => (watchers.add(fn), () => watchers.delete(fn)),
    probe: () => resume(),
    whenOpen,
  };

  const itx = new Proxy({}, {
    get(_t, prop) {
      if (prop === ITX_SESSION) return itxSession;
      if (prop === ITX_RAW_STUB) return main;
      if (prop === "then") return undefined;
      if (main) {
        const val = Reflect.get(main as object, prop);
        if (prop === "cd" && typeof val === "function") {
          return (path: unknown, ...rest: unknown[]) => {
            const out = Reflect.apply(val, main, [path, ...rest]);
            if (typeof path === "string") setContextMeta(out, { session: itxSession, itx, path });
            return out;
          };
        }
        return val;
      }
      return typeof prop === "symbol" ? undefined : createStub([{ kind: "get", prop }]);
    },
  });

  const setState = (nextState: typeof state, detail = "", more?: { code?: number; signIn?: boolean; status?: number }) => {
    state = nextState;
    error = nextState === "auth-ended" ? detail || "refused" : null;
    flushWaiters();
    const mapped: ConnectionStateName =
      state === "open" ? "open"
      : state === "auth-ended" ? "error"
      : state === "closed" ? "closed"
      : attempt > quickWaitsMs.length ? "unreachable"
      : openEpoch === 0 && attempt === 0 ? "opening"
      : "reconnecting";
    const nextError = mapped === "error" ? error ?? undefined : undefined;
    if (connection.epoch !== openEpoch || connection.state !== mapped || connection.error !== nextError) {
      connection = Object.freeze({ epoch: openEpoch, state: mapped, ...(nextError !== undefined && { error: nextError }) });
      for (const fn of [...readers, ...watchers]) quietly(fn);
    }
    quietly(() => onStateChange?.({ state, epoch, attempt, detail, ...more }));
  };

  const askLineLater = () => {
    askTimer = clearTimer(askTimer);
    if (heartbeat && isWsOpen()) askTimer = setTimeout(() => { askTimer = null; void runLivenessProbe("every"); }, ASK_LINE_EVERY_MS);
  };

  const runLivenessProbe = async (why: string) => {
    if (!heartbeat || probeInFlight || !session || !isWsOpen()) return;
    const targetWs = socket, targetRpc = session;
    probeInFlight = true;
    let timer: Timer = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => heartbeat(targetRpc)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`liveness probe timeout (${why})`)), ASK_LINE_EVERY_MS); }),
      ]);
      timer = clearTimer(timer);
      if (disposed || socket !== targetWs) return;
      askLineLater();
    } catch (err) {
      timer = clearTimer(timer);
      if (disposed || socket !== targetWs) return;
      teardown(ITX_LINE_GIVEN_UP.probeUnanswered, "liveness probe failed");
      scheduleReconnect(err instanceof Error ? err.message : `liveness failed (${why})`);
    } finally {
      probeInFlight = false;
    }
  };

  const teardown = (code = 1000, reason = "reconnect") => {
    reconnectTimer = clearTimer(reconnectTimer);
    handshakeTimer = clearTimer(handshakeTimer);
    askTimer = clearTimer(askTimer);
    probeInFlight = false;
    const [prevSession, prevMain, prevSocket, prevListeners] = [session, main, socket, listeners];
    if (sessionGood && now() - openedAt >= 5_000) attempt = 0;
    session = main = socket = listeners = null;
    sessionGood = false;
    if (prevSession) quietly(() => onDisconnect?.());
    if (prevSocket) {
      for (const [ev, fn] of prevListeners ?? []) prevSocket.removeEventListener?.(ev, fn);
      if (prevSocket.readyState === WebSocketImpl.OPEN || prevSocket.readyState === WebSocketImpl.CONNECTING) {
        quietly(() => prevSocket.close(code, reason));
      }
    }
    if (prevMain !== prevSession) quietly(() => (prevMain as { [Symbol.dispose]?: () => void } | null)?.[Symbol.dispose]?.());
    quietly(() => (prevSession as { [Symbol.dispose]?: () => void } | null)?.[Symbol.dispose]?.());
  };

  const endAuth = (detail: string, more?: { code?: number; signIn?: boolean; status?: number }) => {
    if (disposed || state === "auth-ended") return;
    teardown(1000, "refused");
    setState("auth-ended", detail, more);
  };

  const handlePossibleAuthEnd = (detail: string, code?: number) => {
    if (!onAuthEnded || authRetryUsed) { endAuth(detail, { code, signIn: true }); return; }
    authRetryUsed = true;
    void Promise.resolve().then(() => onAuthEnded({ code, reason: detail })).catch(() => false).then((ok) => {
      if (disposed) return;
      if (ok) { attempt = 0; dial(); } else endAuth(detail, { code, signIn: true });
    });
  };

  const probeAuth = (reconnectReason: string | null) => {
    if (!signedOut) return;
    void Promise.resolve().then(() => signedOut()).catch(() => false as const).then((out) => {
      if (disposed || state === "auth-ended") return;
      if (out) {
        const detail = typeof out === "object" ? (out.detail ?? "refused") : "you are not signed in";
        const more = typeof out === "object" ? { ...out } : { signIn: true };
        if (typeof out === "object") delete more.detail;
        endAuth(detail, more);
      } else if (reconnectReason !== null && !socket) {
        scheduleReconnect(reconnectReason, true);
      }
    });
  };

  const scheduleReconnect = (reason = "", probed = false) => {
    if (disposed || state === "auth-ended" || reconnectTimer !== null) return;
    if (options.reconnect === false) { setState("closed", reason, { code: 1006 }); return; }
    const base = attempt < quickWaitsMs.length ? quickWaitsMs[attempt]! : slowWaitMs;
    const delay = base <= 0 ? 0 : Math.round(base * (0.8 + Math.random() * 0.4));
    attempt += 1;
    const detail = reason ? `${reason} (retry #${attempt} in ${delay}ms)` : `retry #${attempt} in ${delay}ms`;
    setState("reconnecting", detail);
    if (attempt > quickWaitsMs.length) {
      for (const w of [...waiters]) { waiters.delete(w); w.reject(new Error(`Mind socket unreachable (attempt ${attempt}): ${detail}`)); }
      if (!probed && signedOut) probeAuth(null);
    }
    if (delay === 0) { dial(); return; }
    reconnectTimer = setTimeout(() => { reconnectTimer = null; dial(); }, delay);
  };

  const dial = () => {
    if (disposed || state === "auth-ended") return;
    teardown(1000, "redial");
    const ws = new WebSocketImpl(typeof url === "function" ? url() : url);
    socket = ws;
    const currentEpoch = ++epoch;
    let wsOpened = false;
    setState(currentEpoch === 1 ? "opening" : "reconnecting", "dialling");

    const onOpen = async () => {
      if (disposed || socket !== ws) return;
      wsOpened = true;
      handshakeTimer = clearTimer(handshakeTimer);
      openedAt = now();
      try {
        const rpc = createRpcSession(ws, localMain);
        session = rpc;
        if (!enter) { main = rpc; flushWaiters(); }
        quietly(() => (rpc as { onRpcBroken?: (fn: (err: unknown) => void) => void }).onRpcBroken?.((err) => {
          if (disposed || socket !== ws || session !== rpc) return;
          teardown(ITX_LINE_GIVEN_UP.rpcBroken, "rpc broken");
          scheduleReconnect(err instanceof Error ? err.message : "rpc broken");
        }));
        if (enter) {
          const entered = await enter(rpc, { attempt, epoch: currentEpoch });
          if (disposed || socket !== ws) return;
          if (isEnterResult(entered)) {
            main = entered.main; flushWaiters();
            if (entered.verify) { await entered.verify; if (disposed || socket !== ws) return; }
          } else {
            main = entered; flushWaiters();
          }
        }
        await onSession?.(itx, currentEpoch);
        if (disposed || socket !== ws) return;
        sessionGood = true; authRetryUsed = false; openEpoch += 1;
        setState("open");
        askLineLater();
      } catch (err) {
        if (disposed || socket !== ws) return;
        onError?.(err);
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "UNAUTHENTICATED" || code === "FORBIDDEN" || (session && enter && !main && ws.readyState === WebSocketImpl.OPEN)) {
          handlePossibleAuthEnd(errorText(err), SIGN_IN_ENDED);
          return;
        }
        teardown(4002, "session setup failed");
        scheduleReconnect(err instanceof Error ? err.message : "setup failed");
      }
    };
    const onClose = (rawEv?: unknown) => {
      if (disposed || socket !== ws) return;
      const ev = (rawEv || {}) as { code?: number; reason?: string };
      teardown();
      if (ev.code === SIGN_IN_ENDED) { handlePossibleAuthEnd(ev.reason || "sign-in ended (1008)", ev.code); return; }
      const why = `closed (${ev.code || 1006})`;
      if (!signedOut || wsOpened) scheduleReconnect(why, false); else probeAuth(why);
    };

    listeners = [["error", () => {}], ["close", onClose], ["open", onOpen]];
    for (const [ev, fn] of listeners.slice(0, 2)) ws.addEventListener(ev, fn);
    if (ws.readyState === WebSocketImpl.OPEN) { void onOpen(); return; }
    handshakeTimer = setTimeout(() => {
      if (disposed || socket !== ws || ws.readyState === WebSocketImpl.OPEN) return;
      teardown(ITX_LINE_GIVEN_UP.handshakeTimeout, "handshake timeout");
      scheduleReconnect("handshake timeout");
    }, handshakeTimeoutMs);
    ws.addEventListener("open", onOpen);
  };

  const resume = () => {
    if (disposed || state === "auth-ended" || socket?.readyState === WebSocketImpl.CONNECTING) return;
    if (socket?.readyState === WebSocketImpl.OPEN) { void runLivenessProbe("resume"); return; }
    reconnectTimer = clearTimer(reconnectTimer);
    attempt = 0;
    dial();
  };

  // a page's own signals, where there is a page (a Node process has none)
  type PageTarget = { addEventListener?(type: string, fn: (ev: unknown) => void): void; removeEventListener?(type: string, fn: (ev: unknown) => void): void };
  const page = globalThis as { window?: PageTarget; document?: PageTarget & { visibilityState?: string } };
  const win = page.window, doc = page.document;
  const onVisibility = () => { if (doc?.visibilityState === "visible") resume(); };
  const onPageShow = (ev: unknown) => { if ((ev as { persisted?: boolean } | null)?.persisted) resume(); };
  win?.addEventListener?.("online", resume);
  win?.addEventListener?.("pageshow", onPageShow);
  doc?.addEventListener?.("visibilitychange", onVisibility);
  // a tab that the browser froze (a background tab, a collapsed tab group) runs again
  doc?.addEventListener?.("resume", resume);
  dial();

  return {
    itx, session: itxSession,
    getState: () => ({ state, epoch, attempt, sessionGood, ...(error !== null && { error }) }),
    getSession: () => session,
    getRawMain: () => main,
    retry() {
      if (disposed) return;
      if (state === "auth-ended") { state = "reconnecting"; error = null; }
      authRetryUsed = false; attempt = 0; dial();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      win?.removeEventListener?.("online", resume);
      win?.removeEventListener?.("pageshow", onPageShow);
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      doc?.removeEventListener?.("resume", resume);
      teardown(1000, "pagehide");
      setState("closed");
    },
    [Symbol.dispose]() { this.dispose(); },
  };
}

export { watchRegistration } from "./registration.ts";
