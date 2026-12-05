import { failureKind } from "iterate/platform-retry";
import { codedError, errorCode, ITERATE_CAUSE_HEADER, ITX_OWN_HEADER } from "iterate/lib";
import { ITERATE_SERVE_TOKEN_HEADER, ITERATE_VISITOR_HEADER } from "iterate/mind-ingress";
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
  canonicalItxExpressionPrefix,
  normalizedItxExpression,
  parse,
  print,
  type ItxExpression,
  type ItxExpressionInput,
} from "iterate/expression";
import { z } from "zod";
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
import type { Subscription } from "../stream/core-processor.ts";

export const RPC_STUB_PAGER_WEBSOCKET_HEADER = "x-itx-rpc-stub-pager";
/** On the attach's 101: the stream's highest durable offset, read in the turn of the attach. */
export const RPC_STUB_PAGER_HEAD_OFFSET_HEADER = "x-itx-head-offset";
/** The close reason of a subscription's pager whose row is gone (`endSubscriptionPagersNotNamed`). */
export const SUBSCRIPTION_ENDED_CLOSE_REASON = "no row of the context names this subscription";
// `redial`: the lender's session lost its pager and dials again, with the events of its first dial.
// `onlyFrom`: the lender (a row's `lentBy`) this attach may take the name's lend from, on a lend
// that takes a lent name only from itself (`appendAtAttach`).
// `lenderStamp`: who lends, as the lender's session knows its caller; the attach stamps each event
// it appends with it, as an append by that caller is stamped (caller.ts `stampCaller`).
// `device`: the lend is a device's, and its start and end are said on /devices/<its name>
// (`deviceOfLend`).
export type RpcStubPagerAttachRequest = {
  rpcStubKey: string;
  appendEvents: StreamEventInput[];
  redial?: boolean;
  onlyFrom?: string;
  lenderStamp?: LenderStamp;
  device?: true;
};

export const LEND_CONNECTED = "events.iterate.com/devices/lend-connected";
export const LEND_ENDED = "events.iterate.com/devices/lend-ended";
/** Why a device's lend ended: its lender closed it, its pager dropped and no lender dialed again
 *  within the grace, or the context found it gone at a wake (the pager went with a reset). */
export type LendEndReason = "closed" | "dropped" | "lost";

/** THE CONTEXT OF A DEVICE'S LEND: /devices/<name> for a named lend of the mind's root,
 *  `itx.<name>`, so the lend's name is the device's and no lender chooses another context. Null
 *  for any other lend. */
export function deviceOfLend(path: string, rpcStubKey: string): string | null {
  if (path !== "/" || !/^itx(\.[a-zA-Z][a-zA-Z0-9]*)+$/.test(rpcStubKey)) return null;
  return `/devices/${rpcStubKey.slice("itx.".length)}`;
}
/** The part of a `Caller` that names who it is, and nothing that gives it power (`platform`,
 *  `app`, `config`, `signer`, `approvedAct`, `runsRow`, `path`, `delivery`). `mind` is left out
 *  on purpose: another mind stamps no event (caller.ts `stampCaller`), so a lend that a mind's
 *  request makes stamps nobody. */
export type LenderStamp = Pick<Caller, "principal" | "grant" | "via" | "onBehalfOf">;
const LenderStampHeader = z.object({
  // a member's, as `Caller.principal` is: a `kind` on it is a defect, never dropped
  principal: MemberPrincipal.nullable(),
  grant: z.string().optional(),
  via: z.object({ appPage: z.string() }).optional(),
  onBehalfOf: OnBehalfOfStamp.optional(),
});
/** WHETHER AN EVENT IS A LEND'S OWN ROW, one that its attach may set and stamp with its lender
 *  (iterate-context.ts `provide` and `subscribe` write no other): the rule at the key whose target
 *  is the stub under it, the subscription `subscription:<name>` that delivers to the stub under
 *  it, or a fetch route whose target is the key's own name. The attach stamps what it appends
 *  with who lends, and readers trust that stamp by the event's type (a run's requester, a
 *  message's speaker): so an attach appends nothing else. */
export function isRowOfLend(event: unknown, rpcStubKey: string): boolean {
  const row = RowOfLend.safeParse(event);
  if (!row.success) return false;
  const { type, payload } = row.data;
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
    // a match or a target that is no expression is no row of the lend
    return false;
  }
}
// An expression as a row's payload holds one, its text or its steps: the codec says whether it
// is one (as fetch-routes.ts `FetchRouteTarget` does).
const ExpressionInput = z.custom<ItxExpressionInput>((value) => {
  try {
    // the cast: the codec checks what it is given, and throws on anything that is no expression
    normalizedItxExpression(value as ItxExpressionInput);
    return true;
  } catch {
    return false;
  }
});
const RowOfLend = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("events.iterate.com/itx/rewrite-rule-configured"),
    payload: z.looseObject({ match: ExpressionInput, target: ExpressionInput }),
  }),
  z.object({
    type: z.literal("events.iterate.com/itx/subscription-configured"),
    payload: z.looseObject({ name: z.string(), target: ExpressionInput }),
  }),
  z.object({
    type: z.literal("events.iterate.com/itx/fetch-route-configured"),
    payload: z.looseObject({ target: ExpressionInput }),
  }),
]);

/** What the built-in `rpcStubs.lend(key)` answers through the context's table: the key, checked,
 *  and the context that answered. The stub never comes here: it stays at the lender's end
 *  (iterate-context.ts `#lendRpcStub`), which dials the pager only with a ticket of its own context.
 *  A ticket is data and opens nothing. */
export type RpcStubLendTicket = { $itxRpcStubLend: { rpcStubKey: string; path: string } };

/** A lend with no row takes no key that a row's lend holds: a rule's (`itx.<name>`, `provide`) or
 *  a subscription's (`subscription:<name>`). The newest pager of a key wins, so such a lend would
 *  take that stub's calls with no row saying who lends. */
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

// URI-encoded (rpc-stub-relay.ts): a header is a ByteString, and a key or an event is not.
// Only the kernel's own pager dial sets this header: every hop that forwards a Request strips it
// (`stampCallerHeaders`), and the boundary strips every `x-itx-*` a caller sends. So a header
// that does not read as the kernel writes it is a defect, and throws: the attach answers 400.
function decodeRpcStubPagerAttachRequest(header: string): RpcStubPagerAttachRequest {
  const decoded = JSON.parse(decodeURIComponent(header)) as Partial<RpcStubPagerAttachRequest>;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of JSON.parse output; the `Partial<...>` cast is a claim, not a guarantee
  if (typeof decoded?.rpcStubKey !== "string" || !Array.isArray(decoded.appendEvents))
    throw new Error("expected { rpcStubKey: string, appendEvents: [] }");
  const { rpcStubKey } = decoded;
  const foreign = decoded.appendEvents.findIndex((event) => !isRowOfLend(event, rpcStubKey));
  if (foreign !== -1)
    throw new Error(
      `appendEvents[${foreign}] is no row of the lend ${JSON.stringify(rpcStubKey)}: an attach appends its lend's own rows alone`,
    );
  // An absent stamp is a lender's session from before the stamp (the attach then stamps nobody);
  // one that is present and does not parse is never taken for an absent one.
  const lenderStamp = LenderStampHeader.optional().safeParse(decoded.lenderStamp);
  if (!lenderStamp.success)
    throw new Error(
      `a lenderStamp that names nobody the context can stamp: ${z.prettifyError(lenderStamp.error)}`,
    );
  return {
    rpcStubKey,
    appendEvents: decoded.appendEvents,
    redial: decoded.redial === true,
    // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of JSON.parse output, as above: a present non-string is dropped, never coerced
    ...(typeof decoded.onlyFrom === "string" && { onlyFrom: decoded.onlyFrom }),
    lenderStamp: lenderStamp.data,
    ...(decoded.device === true && { device: true }),
  };
}

/** What a pager's close un-set for one lent key, as the context records it until the key's next
 *  attach: the rules by their match, the subscriptions and the fetch routes by their name. */
export type UnsetByClose = { rules: string[]; subscriptions: string[]; fetchRoutes: string[] };

/** The record as stored. A list alone is a record from before it held more than rules. */
export function unsetByClose(stored: UnsetByClose | string[] | undefined): UnsetByClose {
  if (Array.isArray(stored)) return { rules: stored, subscriptions: [], fetchRoutes: [] };
  return stored || { rules: [], subscriptions: [], fetchRoutes: [] };
}

/** WHAT A REDIAL SETS AGAIN: its events, less each row that is not this lend's to set. A lend's
 *  rows are its rule, the subscription that delivers to its callback, and its fetch route. A row
 *  that names something else now stays as it is: someone pointed the name elsewhere or masked it
 *  while the pager was down. A name with no row takes the row only when the context itself un-set
 *  it at the pager's close (`unset`, the context's own record): with no such record somebody
 *  removed the row, and that is their word too. The lend then comes back without it, and its
 *  lender lends again to ask for it. A rule or a subscription that still stands as this lend
 *  wrote it is not written again: a stall of the context drops every pager at once, and one more
 *  event for each row of each lend was most of what the mind's root then wrote (30 Nov 2026: 633
 *  of 1,000 events). A rule stands when the reduce would change nothing (the same target,
 *  description and lender); a subscription when its target is the same, since its name is its
 *  key's. A fetch route that is still this lend's is set again. */
export function eventsOfARedial(
  events: StreamEventInput[],
  rows: {
    rules: readonly ItxExpressionRewriteRule[];
    subscriptionTargets: Readonly<Record<string, ItxExpression>>;
    fetchRouteTargets: Readonly<Record<string, ItxExpression>>;
  },
  unset: UnsetByClose,
): StreamEventInput[] {
  /** Whether the row is this lend's to set: the same target still, or gone by the close alone. */
  const own = (row: ItxExpression | null | undefined, target: unknown, unsetHere: boolean) =>
    // oxlint-disable-next-line iterate/simple-truthiness-check -- undefined is no row; null is a mask, which is a row and somebody's word
    row === undefined
      ? unsetHere
      : !!row &&
        !!target &&
        // `target` is the target of one of the lender's own events (WHY THE CASTS ARE SAFE,
        // below): an expression, in any of its spellings
        print(row) === print(normalizedItxExpression(target as ItxExpressionInput));
  // oxlint-disable-next-line iterate/simple-truthiness-check -- undefined is no row, as in `own`
  const stands = (row: ItxExpression | null | undefined) => row !== undefined;
  return events.filter((event) => {
    // WHY THE CASTS ARE SAFE, here and in `own`: the lender's own session wrote each event
    // (iterate-context.ts `provide` and `subscribe`), as a row of the kind its type names.
    if (event.type === "events.iterate.com/itx/rewrite-rule-configured") {
      const { match, target } = normalizeRewriteRuleConfigured(
        event.payload as RewriteRuleConfigured,
      );
      const row = rows.rules.find((rule) => print(rule.match) === print(match));
      // the lender's own row of this type (above)
      const { description, lentBy } = event.payload as { description?: string; lentBy?: string };
      const asWritten = !!row && row.description === description && row.lentBy === lentBy;
      return own(row && row.target, target, unset.rules.includes(print(match))) && !asWritten;
    }
    if (event.type === "events.iterate.com/itx/subscription-configured") {
      // the lender's own row of this type (above)
      const { name, target } = event.payload as { name: string; target: unknown };
      const row = Object.hasOwn(rows.subscriptionTargets, name)
        ? rows.subscriptionTargets[name]
        : undefined;
      // An ephemeral live-callback subscription lives in memory only and leaves no KV unset record
      // on close or DO reset, so a redial re-establishes it whenever no row currently holds `name`.
      return (
        own(row, target, event.ephemeral === true || unset.subscriptions.includes(name)) &&
        !stands(row)
      );
    }
    if (event.type === "events.iterate.com/itx/fetch-route-configured") {
      // the lender's own row of this type (above)
      const { fetchRouteName, target } = event.payload as {
        fetchRouteName: string;
        target: unknown;
      };
      const row = Object.hasOwn(rows.fetchRouteTargets, fetchRouteName)
        ? rows.fetchRouteTargets[fetchRouteName]
        : undefined;
      return own(row, target, unset.fetchRoutes.includes(fetchRouteName));
    }
    return true;
  });
}
/** WHAT AN ATTACH APPENDS, AND WHEN THE RECORD OF THE LAST CLOSE ENDS. The record (what the key's
 *  last close un-set) speaks for one attach that lands. It is ended only after the append came
 *  back: an attach that the stream refuses (a paused stream, a 5xx to the lender) changed
 *  nothing, the lender dials again, and that redial must still find the record, or it would take
 *  a row for one that somebody removed and come back without it.
 *
 *  WHO MAY TAKE A LENT NAME. A first dial with `onlyFrom` (a key's lend) is refused where the
 *  name's own lend (a row at the match with the same target) records another lender: the key
 *  takes a lent name only from itself. The check is here, in the one turn that reads the rows and
 *  appends the rule, because a read of the table and a lend after it are two steps, and a lend
 *  between them would be replaced (the newest pager wins). A row with no lender, the key's own
 *  row, and no row at all leave the name free. A redial is not checked: it is the lend that held
 *  the name before the platform dropped its pager, and a refusal there would page as a failed
 *  redial. The key's program cannot cause a redial: closing its own connection ends the lend. */
export function appendAtAttach(input: {
  events: StreamEventInput[];
  redial: boolean;
  /** The lender this first dial may take the name's lend from; with none, it takes it from any. */
  onlyFrom?: string;
  rows: Parameters<typeof eventsOfARedial>[1];
  record: { read(): UnsetByClose | string[] | undefined; end(): void };
  /** Appends, and throws when the stream refuses. */
  append: (events: StreamEventInput[]) => void;
}): void {
  const { events, redial, onlyFrom, rows, record } = input;
  if (!redial && onlyFrom)
    for (const event of events) {
      if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") continue;
      // the lender's own session wrote the event (WHY THE CASTS ARE SAFE, in `eventsOfARedial`)
      const { match, target } = normalizeRewriteRuleConfigured(
        event.payload as RewriteRuleConfigured,
      );
      const row = rows.rules.find((rule) => print(rule.match) === print(match));
      if (
        row?.target &&
        target &&
        print(row.target) === print(target) &&
        row.lentBy &&
        row.lentBy !== onlyFrom
      )
        throw codedError(
          "FORBIDDEN",
          `${print(match)} is lent by another lender, and this lend takes the name only from itself: stop that lend, then lend again`,
        );
    }
  const kept = redial ? eventsOfARedial(events, rows, unsetByClose(record.read())) : events;
  if (kept.length > 0) input.append(kept);
  record.end();
}
const RPC_STUB_PAGER_WEBSOCKET_TAG = "itx-rpc-stub-pager-websocket";
// Distinctive literals: the auto-response is DO-wide (fetch-upgrade sockets too), so a plain "ping"
// would hijack any client frame equal to it.
export const RPC_STUB_PAGER_KEEPALIVE_REQUEST = "itx-pager-keepalive";
export const RPC_STUB_PAGER_KEEPALIVE_RESPONSE = "itx-pager-keepalive-ack";
// The relay answers a page at once, so 10 s is a dead relay, not a slow one.
const RPC_STUB_PAGE_TIMEOUT_MS = 10_000;
/** How long the rows of a lend stand after its pager dropped with no word from its lender. A
 *  context that stalls drops its pagers, and their relays dial again (nine in ten within 10 s, on
 *  the mind's root, 30 Nov 2026). Un-set at the close, each drop wrote its rows away and back,
 *  and each rule taken away held every writer of the context for the snapshot's lease. */
export const RPC_STUB_PAGER_DROP_GRACE_MS = 15_000;

export type BorrowedRpcStub = RpcStubFetchTransport & {
  invoke(itxExpressionSteps: ItxExpression): Promise<unknown>;
  dup?(): BorrowedRpcStub;
};

export type RpcStubLiveSubscription = { name: string; row: Subscription };

type RpcStubPagerRecord = {
  rpcStubKey: string;
  liveSubscription?: RpcStubLiveSubscription;
};

export function disposeRpcStub(x: unknown): void {
  (x as Partial<Disposable> | null)?.[Symbol.dispose]?.();
}

export class RpcStubDirectory {
  readonly #ctx: Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets">;
  readonly #onPresence: (kind: "attached" | "detached", rpcStubKey: string) => void;
  readonly #unsetWhatNamesRpcStub: (rpcStubKey: string, reason: LendEndReason) => void;
  readonly #rpcStubFetch: RpcStubFetchServer;

  // A borrowed stub pins the DO awake: stubs go back at the pins' release, never per call and never
  // on a timer of their own (a pending timer pins the DO out of hibernation too).
  readonly #borrowedRpcStubs = new Map<string, BorrowedRpcStub>();

  // concurrent cold invokes share one page: a second caller must never replace the first's resolver
  readonly #rpcStubPagesInFlight = new Map<
    string,
    {
      resolve(): void;
      reject(e: Error): void;
      timer: ReturnType<typeof setTimeout>;
      arrived: Promise<void>;
    }
  >();
  // workerd may deliver both webSocketError and webSocketClose for one drop
  readonly #closedRpcStubPagerSockets = new WeakSet<WebSocket>();

  readonly #appendEvents: (
    events: StreamEventInput[],
    lend: {
      rpcStubKey: string;
      redial: boolean;
      onlyFrom?: string;
      lenderStamp?: LenderStamp;
      device?: true;
    },
  ) => void;
  readonly #liveSubscriptionFor?: (rpcStubKey: string) => RpcStubLiveSubscription | undefined;
  readonly #headOffset?: () => number;

  constructor(deps: {
    ctx: Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets">;
    onPresence: (kind: "attached" | "detached", rpcStubKey: string) => void;
    /** Un-sets the rows that name the key's stub: called when its lend is over. */
    unsetWhatNamesRpcStub: (rpcStubKey: string, reason: LendEndReason) => void;
    rpcStubFetch: RpcStubFetchServer;
    appendEvents: (
      events: StreamEventInput[],
      lend: {
        rpcStubKey: string;
        redial: boolean;
        onlyFrom?: string;
        lenderStamp?: LenderStamp;
        device?: true;
      },
    ) => void;
    /** Returns the in-memory live subscription for `rpcStubKey`, stored on the hibernatable socket. */
    liveSubscriptionFor?: (rpcStubKey: string) => RpcStubLiveSubscription | undefined;
    /** The durable offset that an event committed after the attach is above: never an
     *  ephemeral's, which a later incarnation gives again. */
    headOffset?: () => number;
  }) {
    this.#ctx = deps.ctx;
    this.#onPresence = deps.onPresence;
    this.#unsetWhatNamesRpcStub = deps.unsetWhatNamesRpcStub;
    this.#rpcStubFetch = deps.rpcStubFetch;
    this.#appendEvents = deps.appendEvents;
    this.#liveSubscriptionFor = deps.liveSubscriptionFor;
    this.#headOffset = deps.headOffset;
  }

  lendRpcStub(input: { rpcStubKey: string; stub: BorrowedRpcStub }): void {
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

  // `caller`: who the lender's `fetch` is told is asking (`fetchStepsForLoadedCode`).
  async invokeRpcStub(rpcStubKey: string, steps: ItxExpression, caller: Caller): Promise<unknown> {
    const itxExpressionSteps = fetchStepsForLoadedCode(steps, caller);
    let borrowed = this.#borrowedRpcStubs.get(rpcStubKey);
    if (!borrowed && this.#rpcStubPagerFor(rpcStubKey))
      borrowed = await this.#pageRpcStub(rpcStubKey);
    if (!borrowed)
      throw codedError("RPC_STUB_OFFLINE", `rpc stub ${JSON.stringify(rpcStubKey)} is offline`);
    try {
      const terminalFetch = terminalFetchOf(itxExpressionSteps, []);
      if (terminalFetch)
        return await this.#rpcStubFetch.serve(borrowed, terminalFetch.steps, terminalFetch.request);
      return await borrowed.invoke(itxExpressionSteps);
    } catch (error) {
      // A broken stub is dropped (the next call pages again), only if it is still the one this call
      // rode. A lost connection is the lender gone mid-call: coded offline, never an uncoded 500.
      const kind = failureKind(error);
      if (kind !== "disconnected" && kind !== "deploy-reset" && kind !== "overloaded") throw error;
      if (this.#borrowedRpcStubs.get(rpcStubKey) === borrowed) {
        this.#borrowedRpcStubs.delete(rpcStubKey);
        disposeRpcStub(borrowed);
      }
      // A stub that an overload broke replays the overload on every later call (prd 1 Dec 2026: 5
      // to 6 minutes of them after each burst on /). The lender is not gone: the failure stays as it is.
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

  returnBorrowedRpcStubs(): void {
    for (const rpcStubKey of this.#borrowedRpcStubs.keys()) this.#returnBorrowedRpcStub(rpcStubKey);
  }

  // Accept, append and stamp in one synchronous turn, so a refused append leaves no socket, no
  // presence and no row.
  acceptRpcStubPagerWebSocket(request: Request): Response | null {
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
    const { rpcStubKey, appendEvents, redial, onlyFrom, lenderStamp, device } = attachRequest;
    const hadPager = this.#rpcStubPagerFor(rpcStubKey) !== undefined;
    const headOffset = this.#headOffset?.();
    const pair = new WebSocketPair();
    this.#ctx.acceptWebSocket(pair[1], [RPC_STUB_PAGER_WEBSOCKET_TAG]);
    pair[1].serializeAttachment({ rpcStubKey } satisfies RpcStubPagerRecord);
    // The set half, with the pager already accepted, so a push the commit fans out finds it.
    try {
      // also with nothing to append: the attach ends the record of what the last close un-set
      this.#appendEvents(appendEvents, {
        rpcStubKey,
        redial: redial === true,
        onlyFrom,
        lenderStamp,
        device,
      });
    } catch (error) {
      this.#closedRpcStubPagerSockets.add(pair[1]); // its close must not report a presence it never had
      try {
        pair[1].close(1011, "attach refused");
      } catch {
        // already closing
      }
      // 409 = a coded refusal (STREAM_PAUSED, or FORBIDDEN from `appendAtAttach`), which the relay
      // re-throws to the caller; 500 = uncoded. The pager that holds the name is not dropped: that
      // happens only after an append that lands, below.
      const code = errorCode(error);
      return Response.json(
        { code: code || null, message: error instanceof Error ? error.message : String(error) },
        { status: code ? 409 : 500 },
      );
    }
    // Persist the in-memory live subscription on the hibernatable socket so it survives hibernation
    // with zero SQLite writes.
    const liveSubscription = this.#liveSubscriptionFor?.(rpcStubKey);
    if (liveSubscription) {
      try {
        pair[1].serializeAttachment({ rpcStubKey, liveSubscription } satisfies RpcStubPagerRecord);
      } catch {
        // Exceeds the runtime's 16 KiB attachment ceiling (e.g. a very long `consumes` list);
        // keep `{ rpcStubKey }` so the subscription still works while resident. The context's
        // next wake ends it (`endSubscriptionPagersNotNamed`).
      }
    }
    // One pager per key, the newest winning, enforced once it is visible (a concurrent provide's is
    // not yet). A page in flight is the key's, so it is sent again down this pager.
    for (const ws of this.#rpcStubPagerSockets())
      if (ws !== pair[1] && this.#rpcStubPagerRecord(ws).rpcStubKey === rpcStubKey)
        this.#dropReplacedRpcStubPager(ws);
    if (this.#rpcStubPagesInFlight.has(rpcStubKey)) pair[1].send(JSON.stringify({ type: "page" }));
    if (!hadPager) this.#onPresence("attached", rpcStubKey);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      ...(headOffset !== undefined && {
        headers: { [RPC_STUB_PAGER_HEAD_OFFSET_HEADER]: String(headOffset) },
      }),
    });
  }

  // Wire after the DO's own rpc-stub-fetch close routing.
  // Decided here, not in the lender's session: a reconnect replaces the pager (never a detach), so
  // only this side knows a close is the last. The stub is offline at once. Its rows go at once
  // only when the lender closed the pager (1000: the lend is over). Any other close is a drop, and
  // the relay of a live lender dials again: the rows go when the grace ends with no pager. The
  // timer holds this DO resident for the grace; a DO that is reset before it fires un-sets the
  // rows of every key with no pager at its next wake.
  rpcStubPagerClosed(ws: WebSocket, code: number): void {
    if (this.#closedRpcStubPagerSockets.has(ws)) return;
    this.#closedRpcStubPagerSockets.add(ws);
    const { rpcStubKey } = this.#rpcStubPagerRecord(ws);
    if (this.#rpcStubPagerFor(rpcStubKey)) return;
    this.#returnRpcStubAndFailItsPage(rpcStubKey);
    this.#onPresence("detached", rpcStubKey);
    if (code === 1000) return this.#unsetWhatNamesRpcStub(rpcStubKey, "closed");
    setTimeout(() => {
      if (!this.#rpcStubPagerFor(rpcStubKey)) this.#unsetWhatNamesRpcStub(rpcStubKey, "dropped");
    }, RPC_STUB_PAGER_DROP_GRACE_MS);
  }

  #dropReplacedRpcStubPager(ws: WebSocket): void {
    this.#closedRpcStubPagerSockets.add(ws); // its late close event must not touch the key again
    try {
      ws.close(1000, "replaced");
    } catch {
      // already closing
    }
    this.#returnBorrowedRpcStub(this.#rpcStubPagerRecord(ws).rpcStubKey);
  }

  /** A LIVE SUBSCRIPTION THAT ENDED HERE IS SAID TO ITS LENDER. A pager of a subscription's
   *  callback (`subscription:<name>`) that no row names delivers nothing, and its lender's
   *  session would hear nothing of it: the row was un-set by name, or it did not fit the
   *  socket's attachment and went with the incarnation before. The pager is closed as a lend
   *  that is over (1000), so the lender's handle answers `ended()` (./rpc-stub-relay.ts).
   *  `named`: the keys that the context's rows name now. Answers the keys that it ended. */
  endSubscriptionPagersNotNamed(named: ReadonlySet<string>): string[] {
    const ended: string[] = [];
    for (const ws of this.#rpcStubPagerSockets()) {
      const { rpcStubKey } = this.#rpcStubPagerRecord(ws);
      if (!rpcStubKey.startsWith("subscription:") || named.has(rpcStubKey)) continue;
      ended.push(rpcStubKey);
      this.#closedRpcStubPagerSockets.add(ws); // the key is told of here, not at its close event
      try {
        ws.close(1000, SUBSCRIPTION_ENDED_CLOSE_REASON);
      } catch {
        // already closing
      }
      this.#returnRpcStubAndFailItsPage(rpcStubKey);
      this.#onPresence("detached", rpcStubKey);
    }
    return ended;
  }

  listRpcStubKeys(): string[] {
    return [
      ...new Set([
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
      .filter((ws) => ws.readyState === WebSocket.OPEN);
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

  async #pageRpcStub(rpcStubKey: string): Promise<BorrowedRpcStub> {
    let page = this.#rpcStubPagesInFlight.get(rpcStubKey);
    if (!page) {
      let resolve!: () => void;
      let reject!: (e: Error) => void;
      const arrived = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const timer = setTimeout(() => {
        if (!this.#rpcStubPagesInFlight.delete(rpcStubKey)) return;
        // A push it carried is lost: delivery treats RPC_STUB_OFFLINE as heal-by-read, so this line
        // is the only trace of it.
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
      page = { resolve, reject, timer, arrived };
      this.#rpcStubPagesInFlight.set(rpcStubKey, page);
      const ws = this.#rpcStubPagerFor(rpcStubKey)!;
      try {
        ws.send(JSON.stringify({ type: "page" }));
      } catch {
        ws.close(1011, "page send failed");
      }
    }
    await page.arrived;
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

// WHO IS ASKING IS THE CALL'S OWN STATE, NEVER WHAT A REQUEST SAYS. Every hop that forwards a
// Request stamps through here: each header that names a caller is dropped from what came in, and
// set again from the `Caller` of this call. `null`: a Request that names nobody (loaded code's own,
// or one that leaves the platform). The lender and the expiry are the boundary's word to the host
// alone (iterate/principal), which reads them where the request arrives: no hop carries them on.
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
    // a mind's signed statement is the platform's alone: none that code wrote goes on
    ITERATE_STATEMENT_HEADER,
    // who visits is for the code that the ingress names alone (`visitorToken`)
    ITERATE_VISITOR_HEADER,
  ])
    headers.delete(name);
  if (!caller) return;
  if (caller.cause) headers.set(ITERATE_CAUSE_HEADER, causeHeader(caller.cause));
  // the member, or else another mind that asks, each in its own header: one request never names
  // both (iterate/principal `principalStampOf`)
  if (caller.principal) headers.set(ITX_PRINCIPAL_HEADER, JSON.stringify(caller.principal));
  else if (caller.mind) headers.set(ITX_MIND_HEADER, JSON.stringify(caller.mind));
  // a grant rides the member, and any caller that is no mind: a key's session has one and no
  // principal (iterate-context.ts `#lenderStamp`); a grant beside a mind is a defect where it is
  // read, so a mind's request carries none
  if (caller.grant && (caller.principal || !caller.mind))
    headers.set(ITX_GRANT_HEADER, caller.grant);
  // a name may hold any letter, and a header holds bytes (iterate/principal `stampJsonOf`)
  if (caller.person) headers.set(ITX_PERSON_HEADER, stampJsonOf(caller.person));
  if (caller.path) headers.set(ITX_CALLER_PATH_HEADER, caller.path);
  if (caller.app) headers.set(ITX_APP_HEADER, "1");
  if (caller.runsRow) headers.set(ITX_RUNS_ROW_HEADER, "1");
}

/** WHO ASKS IN A CONTEXT'S EXPRESSION FETCH (../iterate-context-durable-object.ts): the `Caller`
 *  that the hop which sent `request` stamped from its own (`stampCallerHeaders`). Every other
 *  source of these headers is stripped (the boundary strips a caller's, `ItxEntrypoint` a loaded
 *  worker's), so they are the hop's word. Who asks is read by the one reader that ingress uses
 *  (iterate/principal `stampedCallerOf`): another mind is `mind`, never a member, and a grant or
 *  a person beside it throws here as it does there. Only the hop's own fields are read here: the
 *  caller's path, its row's run and its cause, each taken off `headers`, the copy that goes on.
 *  `app`: the request came from loaded code. */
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

/** THE REQUEST THAT LOADED CODE GETS, from the arguments of a `fetch` (those of `new Request`: a
 *  Request, or a URL and its init). It says who asks as the call's `Caller` does (the member, the
 *  grant, the signed-in person) and what the host says on every such request
 *  (../host.ts `loadedCodeRequestHeaders`), over whatever the arguments carried. A loaded worker,
 *  a facet of loaded code and a lent stub each get their Request from here, so the SDK's guards
 *  (iterate/sdk `auth`) read the platform's word on any of them. */
export function requestForLoadedCode(
  [input, init]: unknown[],
  caller: Caller,
  cause: Cause | undefined,
  // who visits, signed (`visitorToken`): on the Request of the ingress row's target alone
  visitor?: string,
): Request {
  // The casts: the arguments are the calling code's data, and `new Request` throws a TypeError
  // for what is neither a Request nor a URL, or no init.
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
  // the handoff token is this call's or none: a Request that code sends on carries none
  headers.delete(ITERATE_SERVE_TOKEN_HEADER);
  if (caller.serveToken) headers.set(ITERATE_SERVE_TOKEN_HEADER, caller.serveToken);
  if (visitor) headers.set(ITERATE_VISITOR_HEADER, visitor);
  return new Request(request, { headers });
}

/** WHO VISITS, SIGNED FOR THE CONFIG TO HAND BACK (iterate/mind-ingress `ITERATE_VISITOR_HEADER`).
 *  A call that the config makes has a caller of its own, which names no visitor, so the kernel
 *  cannot read the visitor from that call. The token is the kernel's own word about the one
 *  request that it handed over (the member and the grant, the person, or another mind), under
 *  the host's signing key, for a minute. A request's first call to an app is made at once; a
 *  token that is older names a visitor whom the boundary may no longer admit. */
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
const VisitorClaims = z.object({
  purpose: z.literal("visitor"),
  visitor: z.record(z.string(), z.unknown()),
  expiresAt: z.number(),
});
type Visitor = Pick<Caller, "principal" | "grant" | "person" | "mind">;

/** The visitor that `token` names, or undefined for one that this key did not sign or that has
 *  ended. What the key signed is the kernel's own `Caller` fields; they are still read by the
 *  one reader of a stamped Request (iterate/principal `stampedCallerOf`), which throws for a
 *  member beside a mind and its like, so a mind stays a mind and never reads as a member. */
export async function visitorOfToken(
  token: string,
  secret: string,
  now: number,
): Promise<Visitor | undefined> {
  const claims = VisitorClaims.safeParse(await verifyClaims(token, secret));
  if (!claims.success || claims.data.expiresAt < now) return undefined;
  // the cast: the fields that `visitorToken` signed, checked by the reader below
  const { principal = null, grant, person, mind } = claims.data.visitor as Partial<Visitor>;
  const headers = new Headers();
  stampCallerHeaders(headers, { principal, grant, person, mind });
  stampedCallerOf(new Request("https://visitor.invalid/", { headers }));
  return { principal, grant, person, mind };
}

/** The steps of a call on a facet of loaded code or on a lent stub, with each `fetch` given the
 *  one Request that `requestForLoadedCode` makes of its arguments. Every form of the call goes
 *  through here (`fetch(request)`, `fetch(url, init)`, a `fetch` of a member), so none hands on a
 *  Request as the calling code built it. The cause is not stamped: a facet's call sets its own
 *  (./facet-host.ts), and a lender is told none. */
export function fetchStepsForLoadedCode(steps: ItxExpression, caller: Caller): ItxExpression {
  return steps.map((step) =>
    Array.isArray(step) && step[0] === "fetch"
      ? ["fetch", requestForLoadedCode(step.slice(1), caller, undefined)]
      : step,
  );
}

// Untrusted: shape-checked by the resolver and walled before anything runs.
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

// JSON in an HTTP header must be ASCII; inline worker source may contain any Unicode text.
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

// The live Request always rides as the runtime arg, never as expression data.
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
