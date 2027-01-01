import * as v from "valibot";
import { RpcTarget } from "capnweb";
import { failureKind } from "iterate/platform-retry";
import type { GadgetPresentation, LendEnd } from "iterate/api";
import { codedError, errorCode, gadgetPresentation, jsonEqual, registrationKind, ITERATE_CAUSE_HEADER, ITX_OWN_HEADER } from "iterate/lib";
import { ITERATE_VISITOR_HEADER } from "iterate/mind-ingress";
import { ITERATE_STATEMENT_HEADER } from "iterate/signed";
import {
  ITX_EXPIRES_HEADER,
  ITX_MIND_HEADER,
  ITX_PERSON_HEADER,
  ITX_PRINCIPAL_HEADER,
  MemberPrincipal,
  stampedCallerOf,
  stampJsonOf,
} from "iterate/principal";
import type { StreamEventInput } from "iterate/stream/processor";
import type { RewriteRuleConfigured } from "iterate/api";
import {
  InvokeHandle,
  canonicalItxExpressionPrefix,
  normalizedItxExpression,
  parse,
  print,
  type ItxExpression,
  type ItxExpressionInput,
} from "iterate/expression";
import { causeHeader, newChain, parseCause, type Cause } from "../cause.ts";
import {
  ITX_APP_HEADER,
  ITX_CALLER_PATH_HEADER,
  ITX_RUNS_ROW_HEADER,
  ITX_GRANT_HEADER,
  signClaims,
  verifyClaims,
  type Caller,
} from "../caller.ts";
import { itxHost } from "../host.ts";
import { OnBehalfOfStamp } from "../on-behalf-of.ts";
import {
  FETCH_UPGRADE_CONTEXT_HEADER,
  FETCH_UPGRADE_EYEBALL_HEADER,
  FETCH_UPGRADE_SOCKET_HEADER,
  type RpcStubFetchServer,
  type RpcStubFetchTransport,
} from "./fetch-upgrade.ts";
import {
  type ItxExpressionRewriteRule,
  normalizeRewriteRuleConfigured,
} from "./itx-expression-rewriting.ts";
import type { Residency } from "./residency.ts";
import type { CoreState, Subscription } from "../stream/core-processor.ts";

export const RPC_STUB_PAGER_WEBSOCKET_HEADER = "x-itx-rpc-stub-pager";
export const RPC_STUB_END_HEADER = "x-itx-lend-end";
export const RPC_STUB_REGISTRATION_HEADER = "x-itx-registration";
export const RPC_STUB_PAGER_HEAD_OFFSET_HEADER = "x-itx-head-offset";
export type RpcStubPagerAttachRequest = {
  rpcStubKey: string;
  registration: string;
  appendEvents: StreamEventInput[];
  redial?: boolean;
  renewFrom?: string;
  onlyFrom?: string;
  lenderStamp?: LenderStamp;
  kind?: string;
  presentation?: GadgetPresentation;
};

export type Registration = { pager: string; registration: string; grant?: string; gadget?: string; presentation?: GadgetPresentation };
export function isRegisteredLend({ kind, onlyFrom, lenderStamp, rpcStubKey }: Omit<RpcStubPagerAttachRequest, "appendEvents">) {
  return !!kind || (!!onlyFrom && onlyFrom === lenderStamp?.grant && rpcStubKey.startsWith("itx."));
}

export type LenderStamp = Pick<Caller, "principal" | "grant" | "approvedBy" | "via" | "onBehalfOf">;
const LenderStampHeader = v.object({
  principal: v.nullable(MemberPrincipal),
  grant: v.optional(v.string()),
  approvedBy: v.optional(v.string()),
  via: v.optional(v.object({ appPage: v.string() })),
  onBehalfOf: v.optional(OnBehalfOfStamp),
});
export function isRowOfLend(event: unknown, rpcStubKey: string): boolean {
  const row = v.safeParse(RowOfLend, event);
  if (!row.success) return false;
  const { type, payload } = row.output;
  const targets = (expected: ItxExpressionInput) =>
    print(normalizedItxExpression(payload.target)) === print(normalizedItxExpression(expected));
  const stub: ItxExpression = ["itx", "builtins", "rpcStubs", ["get", rpcStubKey]];
  try {
    if (type === "events.iterate.com/itx/rewrite-rule-configured")
      return canonicalItxExpressionPrefix(payload.match) === rpcStubKey && targets(stub);
    if (type === "events.iterate.com/itx/subscription-configured")
      return rpcStubKey === `subscription:${payload.name}` && targets(stub);
    return targets(rpcStubKey);
  } catch {
    return false;
  }
}
const ExpressionInput = v.custom<ItxExpressionInput>((value) => {
  try {
    normalizedItxExpression(value as ItxExpressionInput);
    return true;
  } catch {
    return false;
  }
});
const RowOfLend = v.variant("type", [
  v.object({
    type: v.literal("events.iterate.com/itx/rewrite-rule-configured"),
    payload: v.looseObject({ match: ExpressionInput, target: ExpressionInput }),
  }),
  v.object({
    type: v.literal("events.iterate.com/itx/subscription-configured"),
    payload: v.looseObject({ name: v.string(), target: ExpressionInput }),
  }),
  v.object({
    type: v.literal("events.iterate.com/itx/fetch-route-configured"),
    payload: v.looseObject({ target: ExpressionInput }),
  }),
]);

export type RpcStubLendTicket = { $itxRpcStubLend: { rpcStubKey: string; path: string } };

export function rpcStubLendTicket(rpcStubKey: unknown, path: string): RpcStubLendTicket {
  if (
    typeof rpcStubKey !== "string" ||
    rpcStubKey.length === 0 ||
    rpcStubKey.length > 256 ||
    rpcStubKey === "itx" ||
    rpcStubKey.startsWith("itx.") ||
    rpcStubKey.startsWith("subscription:")
  )
    throw codedError(
      "INVALID_INPUT",
      "rpcStubs.lend(key, stub): the key is the lender's own word, 1 to 256 characters, and neither a name (itx.<name>, which provide lends) nor a subscription's (subscription:<name>)",
    );
  return { $itxRpcStubLend: { rpcStubKey, path } };
}

export function isRpcStubLendTicket(value: unknown): value is RpcStubLendTicket {
  // oxlint-disable-next-line iterate/simple-truthiness-check -- an answer of any shape: a table may send `rpcStubs` to another object, which answers what it likes
  return typeof value === "object" && value !== null && "$itxRpcStubLend" in value;
}

function decodeRpcStubPagerAttachRequest(header: string): RpcStubPagerAttachRequest {
  const decoded = JSON.parse(decodeURIComponent(header)) as Partial<RpcStubPagerAttachRequest>;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of JSON.parse output; the `Partial<...>` cast is a claim, not a guarantee
  if (typeof decoded?.rpcStubKey !== "string" || !Array.isArray(decoded.appendEvents))
    throw new Error("expected { rpcStubKey: string, appendEvents: [] }");
  const { rpcStubKey, registration, kind, renewFrom } = decoded;
  if ("device" in decoded || "gadget" in decoded) throw new Error("invalid pager request");
  if (!v.is(v.pipe(v.string(), v.uuid()), registration))
    throw new Error("expected a pager registration UUID");
  if (renewFrom !== undefined && (decoded.redial || !v.is(v.pipe(v.string(), v.uuid()), renewFrom)))
    throw new Error("expected a previous pager UUID on a fresh attach");
  const foreign = decoded.appendEvents.findIndex((event) => !isRowOfLend(event, rpcStubKey));
  if (foreign !== -1)
    throw new Error(
      `appendEvents[${foreign}] is no row of the lend ${JSON.stringify(rpcStubKey)}: an attach appends its lend's own rows alone`,
    );
  const lenderStamp = v.safeParse(v.optional(LenderStampHeader), decoded.lenderStamp);
  if (!lenderStamp.success)
    throw new Error(
      `a lenderStamp that names nobody the context can stamp: ${lenderStamp.issues[0].message}`,
    );
  return {
    rpcStubKey,
    registration,
    appendEvents: decoded.appendEvents,
    redial: decoded.redial === true,
    renewFrom,
    // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of JSON.parse output, as above: a present non-string is dropped, never coerced
    ...(typeof decoded.onlyFrom === "string" && { onlyFrom: decoded.onlyFrom }),
    lenderStamp: lenderStamp.output,
    kind: registrationKind(kind),
    presentation: gadgetPresentation(decoded.presentation, kind),
  };
}

type LostRegistration = Pick<Registration, "pager" | "grant" | "gadget">;
export type UnsetByClose = { lost?: LostRegistration; rules: string[]; subscriptions: string[]; fetchRoutes: string[] };

type RowsAtAttach = Pick<CoreState, "itxExpressionRewriteRules" | "subscriptions" | "fetchRoutes">;
function ruleAtAttach(rows: RowsAtAttach, event: StreamEventInput) {
  const { match, target } = normalizeRewriteRuleConfigured(event.payload as RewriteRuleConfigured);
  const key = print(match);
  const row = Object.hasOwn(rows.itxExpressionRewriteRules, key) ? rows.itxExpressionRewriteRules[key] : undefined;
  return { key, target, row };
}
function eventsOfARedial(
  events: StreamEventInput[],
  rows: RowsAtAttach,
  liveSubscriptions: ReadonlyMap<string, Subscription>,
  unset: UnsetByClose = { rules: [], subscriptions: [], fetchRoutes: [] },
): StreamEventInput[] {
  const own = (row: ItxExpression | null | undefined, target: unknown, unsetHere: boolean) =>
    // oxlint-disable-next-line iterate/simple-truthiness-check -- undefined is no row; null is a mask, which is a row and somebody's word
    row === undefined
      ? unsetHere
      : !!row &&
        !!target &&
        print(row) === print(normalizedItxExpression(target as ItxExpressionInput));
  return events.filter((event) => {
    if (event.type === "events.iterate.com/itx/rewrite-rule-configured") {
      const { key, target, row } = ruleAtAttach(rows, event);
      const { description, lentBy, typescript } = event.payload as RewriteRuleConfigured;
      const asWritten = !!row && row.description === description && row.lentBy === lentBy && row.typescript === typescript;
      return own(row?.target, target, unset.rules.includes(key)) && !asWritten;
    }
    if (event.type === "events.iterate.com/itx/subscription-configured") {
      const { name } = event.payload as { name: string };
      const missing = !Object.hasOwn(rows.subscriptions, name) && !liveSubscriptions.has(name);
      return missing && (event.ephemeral === true || unset.subscriptions.includes(name));
    }
    if (event.type === "events.iterate.com/itx/fetch-route-configured") {
      const { fetchRouteName, target } = event.payload as { fetchRouteName: string; target: unknown };
      const row = Object.hasOwn(rows.fetchRoutes, fetchRouteName) ? rows.fetchRoutes[fetchRouteName] : undefined;
      return own(row?.target, target, unset.fetchRoutes.includes(fetchRouteName));
    }
    return true;
  });
}
export function appendAtAttach(input: {
  events: StreamEventInput[];
  redial: boolean;
  onlyFrom?: string;
  rows: RowsAtAttach;
  liveSubscriptions: ReadonlyMap<string, Subscription>;
  record: { read(): UnsetByClose | undefined; end(): void };
  append: (events: StreamEventInput[]) => void;
}): void {
  const { events, redial, onlyFrom, rows, liveSubscriptions, record } = input;
  if (!redial && onlyFrom)
    for (const event of events) {
      if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") continue;
      const { key, target, row } = ruleAtAttach(rows, event);
      if (
        row?.target &&
        target &&
        print(row.target) === print(target) &&
        row.lentBy &&
        row.lentBy !== onlyFrom
      )
        throw codedError(
          "FORBIDDEN",
          `${key} is lent by another lender, and this lend takes the name only from itself: stop that lend, then lend again`,
        );
    }
  const kept = redial ? eventsOfARedial(events, rows, liveSubscriptions, record.read()) : events;
  if (kept.length > 0) input.append(kept);
  record.end();
}
const RPC_STUB_PAGER_WEBSOCKET_TAG = "itx-rpc-stub-pager-websocket";
export const RPC_STUB_PAGER_KEEPALIVE_REQUEST = "itx-pager-keepalive";
export const RPC_STUB_PAGER_KEEPALIVE_RESPONSE = "itx-pager-keepalive-ack";
const RPC_STUB_PAGE_TIMEOUT_MS = 10_000;
export const RPC_STUB_PAGER_DROP_GRACE_MS = 15_000;

export type BorrowedRpcStub = RpcStubFetchTransport & {
  invoke(itxExpressionSteps: ItxExpression): Promise<unknown>;
  dup?(): BorrowedRpcStub;
};

export type RpcStubLiveSubscription = { name: string; row: Subscription };

type RpcStubPagerRecord = {
  rpcStubKey: string;
  registration: string;
  liveSubscription?: RpcStubLiveSubscription;
  pending?: true;
};

export function disposeRpcStub(x: unknown): void {
  (x as Partial<Disposable> | null)?.[Symbol.dispose]?.();
}

// Workerd disposes an entire reply, including every nested stub. A local
// transport may instead return a plain envelope with one or more retained
// handles. Release each distinct handle once, without inspecting its members.
function disposeLateReply(result: unknown) {
  if (!result || typeof result !== "object" || Symbol.dispose in result) return disposeRpcStub(result);
  const prototype = Object.getPrototypeOf(result);
  if (prototype !== Object.prototype && prototype !== null) return;
  const handles = new Set<unknown>();
  for (const field of Object.values(Object.getOwnPropertyDescriptors(result))) {
    if ("value" in field) handles.add(field.value);
  }
  for (const handle of handles) disposeRpcStub(handle);
}

type AppendAtPager = (
  events: StreamEventInput[],
  lend: Omit<RpcStubPagerAttachRequest, "appendEvents" | "redial"> & { redial: boolean },
) => Promise<boolean> | undefined;

class Binding extends RpcTarget {
  readonly #ended = Promise.withResolvers<void>();
  readonly #target: InvokeHandle;
  readonly #controller: AbortController;
  constructor(controller: AbortController, target: InvokeHandle) {
    super();
    this.#controller = controller;
    this.#target = target;
    controller.signal.addEventListener("abort", () => this.#ended.resolve(), { once: true });
  }
  get target() { return this.#target; }
  ended() { return this.#ended.promise; }
  async close() { this[Symbol.dispose](); }
  [Symbol.dispose]() { this.#controller.abort(); }
}

export class RpcStubDirectory {
  readonly #ctx: Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets">;
  readonly #onLastBorrowReturned: () => void;
  readonly #onPresence: (kind: "attached" | "detached", rpcStubKey: string) => void;
  readonly #unsetWhatNamesRpcStub: (rpcStubKey: string, reason: LendEnd) => void;
  readonly #rpcStubFetch: RpcStubFetchServer;

  // A borrowed stub pins the DO awake: stubs go back at the pins' release, never per call and never
  // on a timer of their own (a pending timer pins the DO out of hibernation too).
  readonly #borrowedRpcStubs = new Map<string, BorrowedRpcStub>();

  readonly #rpcStubPagesInFlight = new Map<
    string,
    PromiseWithResolvers<void> & { timer: ReturnType<typeof setTimeout> }
  >();
  // workerd may deliver both webSocketError and webSocketClose for one drop
  readonly #closedRpcStubPagerSockets = new WeakSet<WebSocket>();
  // keys in a drop's grace: held for their lender's re-dial, so a census counts them as there.
  // The dropped pager's accepted live row rides along, to stand again if a replacement is refused.
  readonly #heldForRedial = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; liveSubscription?: RpcStubLiveSubscription }
  >();

  readonly #revokeRegistration: (key: string, reason: "replaced" | "revoked") => void;
  readonly #lostRegistrationFor: (key: string) => LostRegistration | undefined;
  readonly #registrationFor: (rpcStubKey: string) => Registration | undefined;
  readonly #appendEvents: AppendAtPager;
  readonly #ruleFor: (key: string) => ItxExpressionRewriteRule | undefined;
  readonly #bindings = new Map<string, Set<AbortController>>();
  readonly #liveSubscriptionFor: (rpcStubKey: string) => RpcStubLiveSubscription | undefined;
  readonly #rejectLiveSubscription: (failed: RpcStubLiveSubscription, previous?: RpcStubLiveSubscription) => void;
  readonly #headOffset?: () => number;

  constructor(deps: {
    ctx: Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets">;
    onLastBorrowReturned: () => void;
    onPresence: (kind: "attached" | "detached", rpcStubKey: string) => void;
    unsetWhatNamesRpcStub: (rpcStubKey: string, reason: LendEnd) => void;
    rpcStubFetch: RpcStubFetchServer;
    revokeRegistration: (key: string, reason: "replaced" | "revoked") => void;
    lostRegistrationFor: (key: string) => LostRegistration | undefined;
    registrationFor: (rpcStubKey: string) => Registration | undefined;
    ruleFor: (key: string) => ItxExpressionRewriteRule | undefined;
    appendEvents: AppendAtPager;
    /** Returns the in-memory live subscription for `rpcStubKey`, stored on the hibernatable socket. */
    liveSubscriptionFor: (rpcStubKey: string) => RpcStubLiveSubscription | undefined;
    /** Takes back the row `failed`, which no socket could store: the row of the pager that still
     *  holds the name stands again, and a row with no pager ends. */
    rejectLiveSubscription: (failed: RpcStubLiveSubscription, previous?: RpcStubLiveSubscription) => void;
    headOffset?: () => number;
  }) {
    this.#ctx = deps.ctx;
    this.#onPresence = deps.onPresence;
    this.#onLastBorrowReturned = deps.onLastBorrowReturned;
    this.#unsetWhatNamesRpcStub = deps.unsetWhatNamesRpcStub;
    this.#rpcStubFetch = deps.rpcStubFetch;
    this.#revokeRegistration = deps.revokeRegistration;
    this.#lostRegistrationFor = deps.lostRegistrationFor;
    this.#registrationFor = deps.registrationFor;
    this.#ruleFor = deps.ruleFor;
    this.#appendEvents = deps.appendEvents;
    this.#liveSubscriptionFor = deps.liveSubscriptionFor;
    this.#rejectLiveSubscription = deps.rejectLiveSubscription;
    this.#headOffset = deps.headOffset;
  }

  lendRpcStub(input: { rpcStubKey: string; registration: string; stub: BorrowedRpcStub }): void {
    // A page answered after replacement must not supply the new pager's stub.
    const pager = this.#rpcStubPagerFor(input.rpcStubKey);
    if (!pager || !input.registration || this.#rpcStubPagerRecord(pager).registration !== input.registration)
      return;
    const previous = this.#borrowedRpcStubs.get(input.rpcStubKey);
    this.#borrowedRpcStubs.set(input.rpcStubKey, input.stub.dup?.() ?? input.stub);
    if (previous) disposeRpcStub(previous);
    const page = this.#rpcStubPagesInFlight.get(input.rpcStubKey);
    if (page) {
      clearTimeout(page.timer);
      this.#rpcStubPagesInFlight.delete(input.rpcStubKey);
      page.resolve();
    }
  }

  #named(key: string, grant?: string): boolean {
    const rule = this.#ruleFor(key);
    return !!rule && rule.lentBy === grant &&
      jsonEqual(rule.target, ["itx", "builtins", "rpcStubs", ["get", key]]);
  }

  // A rewrite can be the first event after eviction, before any socket redials.
  endUnboundRegistration(key: string): void {
    const owner = this.#registrationFor(key);
    if (!owner || this.#named(key, owner.grant)) return;
    this.#cancelGrace(key);
    this.#endBindings(key);
    this.#returnRpcStubAndFailItsPage(key);
    // The incoming pager is accepted before its rewrite commits. A different
    // grant providing the same name is still a replacement, not a rule removal.
    const sockets = this.#rpcStubPagerSockets();
    const reason = sockets.some(ws => {
      const record = this.#rpcStubPagerRecord(ws);
      return record.rpcStubKey === key && record.registration !== owner.pager;
    }) ? "replaced" : "revoked";
    for (const ws of sockets) {
      const record = this.#rpcStubPagerRecord(ws);
      if (record.rpcStubKey !== key || record.registration !== owner.pager) continue;
      this.#retirePager(ws, 1000, reason);
      if (!this.#rpcStubPagerFor(key)) this.#onPresence("detached", key);
    }
    // The new rule may name the same key with a different grant. Never unset it.
    this.#revokeRegistration(key, reason);
  }

  // The target only serves this registration. Handles returned by a factory are
  // already real RPC stubs, so they need a single end signal, not a lookup per call.
  bind(
    key: string,
    registration: string,
    caller: Caller,
    pins: Pick<Residency, "pinCallStarted" | "pinCallEnded">,
  ) {
    const pager = this.#rpcStubPagerFor(key);
    const record = pager && this.#rpcStubPagerRecord(pager);
    const owner = record && !record.pending && this.#registrationFor(key);
    if (!owner || owner.registration !== registration || owner.pager !== record.registration ||
        !this.#named(key, owner.grant))
      throw codedError("RPC_STUB_OFFLINE", "Registration unavailable");
    const bound = this.#bindings.get(key) ?? new Set<AbortController>();
    this.#bindings.set(key, bound);
    const controller = new AbortController();
    bound.add(controller);
    const { signal } = controller;
    signal.addEventListener("abort", () => {
      bound.delete(controller);
      if (!bound.size) this.#bindings.delete(key);
    }, { once: true });
    const target = new InvokeHandle(async (steps) => {
      const cancelled = Promise.withResolvers<never>();
      const stop = () => cancelled.reject(codedError("RPC_STUB_OFFLINE", "Registration ended"));
      signal.addEventListener("abort", stop, { once: true });
      pins.pinCallStarted("rpc-stub");
      try {
        const invoked = this.invokeRpcStub(key, steps, caller, signal).then((result) => {
          if (signal.aborted) {
            disposeLateReply(result);
            throw codedError("RPC_STUB_OFFLINE", "Registration ended");
          }
          return result;
        });
        return await Promise.race([cancelled.promise, invoked]);
      } finally {
        signal.removeEventListener("abort", stop);
        pins.pinCallEnded();
      }
    });
    return new Binding(controller, target);
  }

  #endBindings(key: string): void {
    for (const controller of this.#bindings.get(key) ?? []) controller.abort();
  }

  async invokeRpcStub(rpcStubKey: string, steps: ItxExpression, caller: Caller, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw codedError("RPC_STUB_OFFLINE", "Registration ended");
    const itxExpressionSteps = fetchStepsForLoadedCode(steps, caller);
    let borrowed = this.#borrowedRpcStubs.get(rpcStubKey);
    if (!borrowed) {
      const pager = this.#rpcStubPagerFor(rpcStubKey);
      if (pager) borrowed = await this.#pageRpcStub(rpcStubKey, pager);
    }
    if (!borrowed || signal?.aborted)
      throw codedError("RPC_STUB_OFFLINE", `rpc stub ${JSON.stringify(rpcStubKey)} is offline`);
    try {
      const terminalFetch = terminalFetchOf(itxExpressionSteps, []);
      if (terminalFetch)
        return await this.#rpcStubFetch.serve(borrowed, terminalFetch.steps, terminalFetch.request);
      return await borrowed.invoke(itxExpressionSteps);
    } catch (error) {
      const kind = failureKind(error);
      if (kind !== "disconnected" && kind !== "deploy-reset" && kind !== "overloaded") throw error;
      if (this.#borrowedRpcStubs.get(rpcStubKey) === borrowed)
        this.#returnBorrowedRpcStub(rpcStubKey);
      if (kind === "overloaded") throw error;
      throw codedError(
        "RPC_STUB_OFFLINE",
        `rpc stub ${JSON.stringify(rpcStubKey)} went offline mid-call (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  hasBorrowedRpcStubs(): boolean {
    return this.#borrowedRpcStubs.size > 0;
  }

  onlySubscriptionStubsBorrowed(): boolean {
    for (const key of this.#borrowedRpcStubs.keys())
      if (!key.startsWith("subscription:")) return false;
    return this.#borrowedRpcStubs.size > 0;
  }

  returnBorrowedRpcStubs(): void {
    for (const rpcStubKey of this.#borrowedRpcStubs.keys()) this.#returnBorrowedRpcStub(rpcStubKey);
  }

  acceptRpcStubPagerWebSocket(request: Request): Response | {
    afterConnect: () => Promise<Response>;
  } | null {
    const header = request.headers.get(RPC_STUB_PAGER_WEBSOCKET_HEADER);
    // oxlint-disable-next-line iterate/simple-truthiness-check -- an ABSENT header (null) means "not this request"; a present-but-empty one is malformed input that must fall through to the parse/tag below and be refused, never quietly treated as absent (the same present-vs-absent distinction the DO's `fetch` keeps)
    if (header === null) return null;
    let attachRequest: RpcStubPagerAttachRequest;
    try {
      attachRequest = decodeRpcStubPagerAttachRequest(header);
    } catch (error) {
      return new Response(
        `malformed ${RPC_STUB_PAGER_WEBSOCKET_HEADER} header: ${error instanceof Error ? error.message : String(error)}\n`,
        { status: 400 },
      );
    }
    const { rpcStubKey, registration, appendEvents, redial, onlyFrom, lenderStamp, kind, presentation } =
      attachRequest;
    const current = this.#rpcStubPagerFor(rpcStubKey);
    const registered = isRegisteredLend(attachRequest);
    const { renewFrom } = attachRequest;
    if (redial || renewFrom) {
      // Check ownership before touching a replacement or its grace period.
      const owner = this.#registrationFor(rpcStubKey);
      const expected = renewFrom ?? registration;
      const superseded = (owner && owner.pager !== expected) ||
        (current && this.#rpcStubPagerRecord(current).registration !== expected);
      // Automatic expiry may authorize a fresh registration, never a redial
      // of the old one. A later loss of the same name cannot authorize it.
      const lost = registered && !owner && !current && !this.#ruleFor(rpcStubKey)
        ? this.#lostRegistrationFor(rpcStubKey) : undefined;
      const previous = owner ?? lost;
      const matches = registered
        ? previous && previous.pager === expected && previous.gadget === kind &&
          previous.grant === lenderStamp?.grant &&
          (!owner || (owner.registration && this.#named(rpcStubKey, owner.grant)))
        : !owner && !renewFrom;
      if (superseded || !matches || (redial && lost)) {
        const reason = superseded ? "replaced" : matches && lost ? "lost" : "revoked";
        return Response.json({ code: "FORBIDDEN", message: "pager registration ended" }, {
          status: 409, headers: { [RPC_STUB_END_HEADER]: reason },
        });
      }
    }
    const isSubscription = rpcStubKey.startsWith("subscription:");
    const noLiveRow = `live subscription ${JSON.stringify(rpcStubKey)} has no row`;
    // Subscription pagers without inline events attach to a pre-appended row (inline events append their own).
    let liveSubscription: RpcStubLiveSubscription | undefined;
    if (isSubscription && appendEvents.length === 0) {
      liveSubscription = this.#liveSubscriptionFor(rpcStubKey);
      if (!liveSubscription)
        return Response.json({ code: "FORBIDDEN", message: noLiveRow }, { status: 409 });
    }
    const hadPager = current !== undefined;
    const headOffset = this.#headOffset?.();
    const pair = new WebSocketPair();
    this.#ctx.acceptWebSocket(pair[1], [RPC_STUB_PAGER_WEBSOCKET_TAG]);
    const record: RpcStubPagerRecord = { rpcStubKey, registration };
    let receipt: Promise<boolean> | undefined;
    try {
      // An inline append may inspect this socket: it carries its base record until its row exists.
      pair[1].serializeAttachment(record);
      receipt = this.#appendEvents(appendEvents, {
        rpcStubKey,
        registration,
        redial: redial === true,
        onlyFrom,
        lenderStamp,
        kind,
        presentation,
      });
      liveSubscription ??= this.#liveSubscriptionFor(rpcStubKey);
      if (isSubscription && !liveSubscription) throw codedError("FORBIDDEN", noLiveRow);
      // The live subscription rides the hibernatable socket (zero SQLite writes), so a pager whose
      // row cannot be stored there is refused before it takes anything over.
      if (liveSubscription)
        try {
          pair[1].serializeAttachment({ ...record, liveSubscription });
        } catch {
          // The row of the active socket, or else of a dropped lender's grace, stands again.
          this.#rejectLiveSubscription(
            liveSubscription,
            current
              ? this.#rpcStubPagerRecord(current).liveSubscription
              : this.#heldForRedial.get(rpcStubKey)?.liveSubscription,
          );
          throw codedError("INVALID_INPUT", "live subscription could not be stored on its pager");
        }
    } catch (error) {
      this.#retirePager(pair[1], 1011, "attach refused"); // its close must not report a presence it never had
      const code = errorCode(error);
      return Response.json(
        { code: code || null, message: error instanceof Error ? error.message : String(error) },
        { status: code ? 409 : 500 },
      );
    }
    // Only a successful attach takes ownership. A refused replacement
    // leaves the previous lender's remaining grace untouched.
    if (!redial) this.#endBindings(rpcStubKey);
    this.#returnBorrowedRpcStub(rpcStubKey);
    this.#cancelGrace(rpcStubKey);
    // A socket already closing can still have an undelivered close event.
    // Retire it too, even if the new pager drops before that event arrives.
    for (const ws of this.#ctx.getWebSockets(RPC_STUB_PAGER_WEBSOCKET_TAG))
      if (
        ws !== pair[1] &&
        !this.#closedRpcStubPagerSockets.has(ws) &&
        this.#rpcStubPagerRecord(ws).rpcStubKey === rpcStubKey
      )
        this.#retirePager(ws, 1000, "replaced");
    if (this.#rpcStubPagesInFlight.has(rpcStubKey)) pair[1].send(JSON.stringify({ type: "page" }));
    if (!hadPager) this.#onPresence("attached", rpcStubKey);
    const receiptId = registered && !receipt && this.#registrationFor(rpcStubKey)?.registration;
    const response = new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: {
        ...(headOffset !== undefined && { [RPC_STUB_PAGER_HEAD_OFFSET_HEADER]: String(headOffset) }),
        ...(receiptId && { [RPC_STUB_REGISTRATION_HEADER]: receiptId }),
      },
    });
    if (!receipt) return response;
    pair[1].serializeAttachment({ ...record, pending: true });
    // No caller can bind before the registration has committed.
    return {
      afterConnect: async () => {
        const connected = await receipt;
        const ws = pair[1];
        if (this.#closedRpcStubPagerSockets.has(ws) || ws.readyState !== WebSocket.OPEN)
          return Response.json({ message: "lend superseded" }, { status: 409 });
        const owner = this.#registrationFor(rpcStubKey);
        if (connected && owner?.pager === registration && this.#named(rpcStubKey, owner.grant)) {
          // Return the public event ID only to this provide. The pager ID stays private.
          response.headers.set(RPC_STUB_REGISTRATION_HEADER, owner.registration);
          ws.serializeAttachment(record);
          return response;
        }
        // The event may have committed despite the failed acknowledgement.
        // Retire exactly this socket and order an end after that attempt.
        this.rpcStubPagerClosed(ws, 1000);
        ws.close(1000, "registration failed");
        return Response.json({ message: "registration failed" }, { status: 503 });
      },
    };
  }

  rpcStubPagerClosed(ws: WebSocket, code: number, reason = ""): void {
    if (this.#closedRpcStubPagerSockets.has(ws)) return;
    this.#closedRpcStubPagerSockets.add(ws);
    const { rpcStubKey, liveSubscription } = this.#rpcStubPagerRecord(ws);
    if (this.#rpcStubPagerFor(rpcStubKey)) return;
    this.#returnRpcStubAndFailItsPage(rpcStubKey);
    this.#onPresence("detached", rpcStubKey);
    if (code === 1000) {
      this.#cancelGrace(rpcStubKey);
      this.#endBindings(rpcStubKey);
      const end = reason === "recalled" || reason === "replaced" || reason === "revoked" || reason === "disconnected"
        ? reason : "closed";
      return this.#unsetWhatNamesRpcStub(rpcStubKey, end);
    }
    this.#unsetUnlessRedialed(
      rpcStubKey,
      code === 4000 && reason === "disconnected" ? reason : "lost",
      liveSubscription,
    );
  }

  /** A key that a row names and no pager holds at a wake or a resume: a deploy took its socket with
   *  no close event, so it is a drop, and its lender has the same grace to re-dial. */
  rpcStubPagerLost(rpcStubKey: string): void {
    this.#onPresence("detached", rpcStubKey);
    this.#unsetUnlessRedialed(rpcStubKey, "lost", this.#liveSubscriptionFor(rpcStubKey));
  }

  #cancelGrace(rpcStubKey: string): void {
    clearTimeout(this.#heldForRedial.get(rpcStubKey)?.timer);
    this.#heldForRedial.delete(rpcStubKey);
  }

  #unsetUnlessRedialed(
    rpcStubKey: string,
    reason: LendEnd,
    liveSubscription?: RpcStubLiveSubscription,
  ): void {
    this.#cancelGrace(rpcStubKey);
    const timer = setTimeout(() => {
      if (this.#heldForRedial.get(rpcStubKey)?.timer !== timer) return;
      this.#heldForRedial.delete(rpcStubKey);
      if (!this.#rpcStubPagerFor(rpcStubKey)) {
        this.#endBindings(rpcStubKey);
        this.#unsetWhatNamesRpcStub(rpcStubKey, reason);
      }
    }, RPC_STUB_PAGER_DROP_GRACE_MS);
    this.#heldForRedial.set(rpcStubKey, { timer, liveSubscription });
  }

  #retirePager(ws: WebSocket, code: number, reason: string): void {
    this.#closedRpcStubPagerSockets.add(ws); // exclude from close-event handling before any close
    try {
      ws.close(code, reason);
    } catch {
      // already closing
    }
  }

  endSubscriptionPagersNotNamed(namedKeys: () => ReadonlySet<string>): string[] {
    let named: ReadonlySet<string> | undefined;
    const isNamed = (rpcStubKey: string) => (named ??= namedKeys()).has(rpcStubKey);
    const ended: string[] = [];
    for (const ws of this.#rpcStubPagerSockets()) {
      const { rpcStubKey } = this.#rpcStubPagerRecord(ws);
      if (!rpcStubKey.startsWith("subscription:") || isNamed(rpcStubKey)) continue;
      ended.push(rpcStubKey);
      this.#retirePager(ws, 1000, "closed"); // the key is told of here, not at its close event
      this.#returnRpcStubAndFailItsPage(rpcStubKey);
      this.#onPresence("detached", rpcStubKey);
    }
    // A withdrawn row must not stand again: its grace runs on, with nothing to restore.
    for (const [rpcStubKey, held] of this.#heldForRedial)
      if (rpcStubKey.startsWith("subscription:") && held.liveSubscription && !isNamed(rpcStubKey))
        delete held.liveSubscription;
    return ended;
  }

  /** The keys held here: a borrowed stub's, a live pager's, and one in its drop's grace, which its
   *  lender may re-dial (a census that took it for gone would end what the grace keeps). */
  listRpcStubKeys(): string[] {
    return [
      ...new Set([
        ...this.#heldForRedial.keys(),
        ...this.#borrowedRpcStubs.keys(),
        ...this.#rpcStubPagerRecords().map((record) => record.rpcStubKey),
      ]),
    ];
  }

  liveSubscriptions(): RpcStubLiveSubscription[] {
    return this.#rpcStubPagerRecords().flatMap((record) =>
      record.liveSubscription ? [record.liveSubscription] : [],
    );
  }

  #rpcStubPagerSockets(): WebSocket[] {
    return this.#ctx
      .getWebSockets(RPC_STUB_PAGER_WEBSOCKET_TAG)
      .filter((ws) => ws.readyState === WebSocket.OPEN && !this.#closedRpcStubPagerSockets.has(ws));
  }
  #rpcStubPagerRecords(): RpcStubPagerRecord[] {
    return this.#rpcStubPagerSockets().map((ws) => this.#rpcStubPagerRecord(ws));
  }
  #rpcStubPagerFor(rpcStubKey: string): WebSocket | undefined {
    return this.#rpcStubPagerSockets().find(
      (ws) => this.#rpcStubPagerRecord(ws).rpcStubKey === rpcStubKey,
    );
  }
  #rpcStubPagerRecord(ws: WebSocket): RpcStubPagerRecord {
    return ws.deserializeAttachment() as RpcStubPagerRecord;
  }

  async #pageRpcStub(rpcStubKey: string, ws: WebSocket): Promise<BorrowedRpcStub> {
    let page = this.#rpcStubPagesInFlight.get(rpcStubKey);
    if (!page) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => {
        if (!this.#rpcStubPagesInFlight.delete(rpcStubKey)) return;
        console.warn({
          event: "rpc-stub-page-timed-out",
          namespace: "rpc-stubs",
          message:
            "a paged relay did not lend within the page timeout: the calls waiting on it fail",
          rpcStubKey,
          waitedMs: RPC_STUB_PAGE_TIMEOUT_MS,
        });
        reject(
          codedError("RPC_STUB_OFFLINE", `rpc stub ${JSON.stringify(rpcStubKey)}: page timed out`),
        );
      }, RPC_STUB_PAGE_TIMEOUT_MS);
      page = { promise, resolve, reject, timer };
      this.#rpcStubPagesInFlight.set(rpcStubKey, page);
      try {
        ws.send(JSON.stringify({ type: "page" }));
      } catch {
        ws.close(1011, "page send failed");
      }
    }
    await page.promise;
    const borrowed = this.#borrowedRpcStubs.get(rpcStubKey);
    if (!borrowed)
      throw codedError(
        "RPC_STUB_OFFLINE",
        `rpc stub ${JSON.stringify(rpcStubKey)}: page answered empty`,
      );
    return borrowed;
  }

  #returnBorrowedRpcStub(rpcStubKey: string): void {
    const borrowed = this.#borrowedRpcStubs.get(rpcStubKey);
    if (!borrowed) return;
    this.#borrowedRpcStubs.delete(rpcStubKey);
    // A pager can detach between calls. No later call may come to cancel the idle timer.
    if (this.#borrowedRpcStubs.size === 0) this.#onLastBorrowReturned();
    disposeRpcStub(borrowed);
  }

  #returnRpcStubAndFailItsPage(rpcStubKey: string): void {
    this.#returnBorrowedRpcStub(rpcStubKey);
    const page = this.#rpcStubPagesInFlight.get(rpcStubKey);
    if (page) {
      clearTimeout(page.timer);
      this.#rpcStubPagesInFlight.delete(rpcStubKey);
      page.reject(
        codedError("RPC_STUB_OFFLINE", `rpc stub ${JSON.stringify(rpcStubKey)} went offline`),
      );
    }
  }
}

export const ITX_EXPRESSION_FETCH_HEADER = "x-itx-expression";

export function stampCallerHeaders(headers: Headers, caller: Caller | null): void {
  for (const name of [
    ITX_PRINCIPAL_HEADER,
    ITX_MIND_HEADER,
    ITX_GRANT_HEADER,
    ITX_PERSON_HEADER,
    ITX_EXPIRES_HEADER,
    ITX_CALLER_PATH_HEADER,
    ITX_APP_HEADER,
    ITX_RUNS_ROW_HEADER,
    RPC_STUB_PAGER_WEBSOCKET_HEADER,
    FETCH_UPGRADE_SOCKET_HEADER,
    FETCH_UPGRADE_CONTEXT_HEADER,
    FETCH_UPGRADE_EYEBALL_HEADER,
    ITERATE_CAUSE_HEADER,
    ITX_OWN_HEADER,
    ITX_EXPRESSION_FETCH_HEADER,
    ITERATE_STATEMENT_HEADER,
    ITERATE_VISITOR_HEADER,
  ])
    headers.delete(name);
  if (!caller) return;
  if (caller.cause) headers.set(ITERATE_CAUSE_HEADER, causeHeader(caller.cause));
  if (caller.principal) headers.set(ITX_PRINCIPAL_HEADER, JSON.stringify(caller.principal));
  else if (caller.mind) headers.set(ITX_MIND_HEADER, JSON.stringify(caller.mind));
  if (caller.grant && (caller.principal || !caller.mind))
    headers.set(ITX_GRANT_HEADER, caller.grant);
  if (caller.person) headers.set(ITX_PERSON_HEADER, stampJsonOf(caller.person));
  if (caller.path) headers.set(ITX_CALLER_PATH_HEADER, caller.path);
  if (caller.app) headers.set(ITX_APP_HEADER, "1");
  if (caller.runsRow) headers.set(ITX_RUNS_ROW_HEADER, "1");
}

export function callerOfStampedRequest(request: Request, headers: Headers, app: boolean): Caller {
  const { principal, mind, grant, person } = stampedCallerOf(request);
  const path = headers.get(ITX_CALLER_PATH_HEADER) || undefined;
  headers.delete(ITX_CALLER_PATH_HEADER);
  const runsRow = headers.get(ITX_RUNS_ROW_HEADER) !== null;
  headers.delete(ITX_RUNS_ROW_HEADER);
  const cause = parseCause(headers.get(ITERATE_CAUSE_HEADER)) ?? newChain("a request");
  headers.delete(ITERATE_CAUSE_HEADER);
  return {
    principal,
    grant,
    person,
    mind,
    path,
    cause,
    ...(app && { app: true as const }),
    ...(runsRow && { runsRow: true as const }),
  };
}

export function requestForLoadedCode(
  [input, init]: unknown[],
  caller: Caller,
  cause: Cause | undefined,
  visitor?: string,
): Request {
  const request = new Request(input as RequestInfo, init as RequestInit | undefined);
  const headers = new Headers(request.headers);
  stampCallerHeaders(headers, {
    principal: caller.principal,
    grant: caller.grant,
    person: caller.person,
    mind: caller.mind,
    cause,
  });
  for (const [name, value] of Object.entries(itxHost().loadedCodeRequestHeaders?.() || {}))
    headers.set(name, value);
  if (visitor) headers.set(ITERATE_VISITOR_HEADER, visitor);
  return new Request(request, { headers });
}

export function visitorToken(caller: Caller, secret: string, now: number): Promise<string> {
  const { principal, grant, person, mind } = caller;
  return signClaims(
    {
      purpose: "visitor",
      visitor: { principal, grant, person, mind },
      expiresAt: now + VISITOR_TOKEN_MS,
    },
    secret,
  );
}
const VISITOR_TOKEN_MS = 60_000;
const VisitorClaims = v.object({
  purpose: v.literal("visitor"),
  visitor: v.record(v.string(), v.unknown()),
  expiresAt: v.pipe(v.number(), v.finite()),
});
type Visitor = Pick<Caller, "principal" | "grant" | "person" | "mind">;

export async function visitorOfToken(
  token: string,
  secret: string,
  now: number,
): Promise<Visitor | undefined> {
  const claims = v.safeParse(VisitorClaims, await verifyClaims(token, secret));
  if (!claims.success || claims.output.expiresAt < now) return undefined;
  const { principal = null, grant, person, mind } = claims.output.visitor as Partial<Visitor>;
  const headers = new Headers();
  stampCallerHeaders(headers, { principal, grant, person, mind });
  stampedCallerOf(new Request("https://visitor.invalid/", { headers }));
  return { principal, grant, person, mind };
}

export function fetchStepsForLoadedCode(steps: ItxExpression, caller: Caller): ItxExpression {
  return steps.map((step) =>
    Array.isArray(step) && step[0] === "fetch"
      ? ["fetch", requestForLoadedCode(step.slice(1), caller, undefined)]
      : step,
  );
}

export function parseFetchExpression(header: string): ItxExpression {
  try {
    return header.trimStart().startsWith("[")
      ? (JSON.parse(header) as ItxExpression)
      : parse(header);
  } catch (error) {
    throw codedError(
      "INVALID_INPUT",
      `x-itx-expression ${JSON.stringify(header.slice(0, 200))} is no itx expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function encodeFetchExpression(expression: ItxExpression): string {
  return JSON.stringify(expression).replace(
    /[\u0080-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function splitTerminalFetch(
  expression: ItxExpression,
): { steps: ItxExpression; fetchArgs: unknown[] } | null {
  const last = expression.at(-1);
  if (last === "fetch") return { steps: expression.slice(0, -1), fetchArgs: [] };
  if (Array.isArray(last) && last[0] === "fetch")
    return { steps: expression.slice(0, -1), fetchArgs: last.slice(1) };
  return null;
}

export function itxExpressionEndingInFetch(expr: ItxExpression): ItxExpression {
  const terminal = splitTerminalFetch(expr);
  if (terminal && terminal.fetchArgs.length > 0)
    throw new Error(
      `fetch takes no expression args — the live Request rides in as the runtime arg (got ${JSON.stringify(terminal.fetchArgs)})`,
    );
  return [...(terminal?.steps || expr), "fetch"];
}

export function terminalFetchOf(
  expression: ItxExpression,
  args: unknown[],
): { steps: ItxExpression; request: Request } | null {
  const terminal = splitTerminalFetch(expression);
  if (!terminal) return null;
  const [request, ...rest] = [...terminal.fetchArgs, ...args];
  return rest.length === 0 && request instanceof Request
    ? { steps: terminal.steps, request }
    : null;
}
