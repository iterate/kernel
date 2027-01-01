import * as v from "valibot";
import {
  codedError,
  errorCode,
  jsonEqual,
  releaseRpcSessions,
  resolveContextPath,
} from "iterate/lib";
import type { RewriteRuleConfigured, RewriteRuleListEntry } from "iterate/api";
import {
  canonicalItxExpressionPrefix,
  normalizedItxExpression,
  containsItxExpressionHole,
  isItxExpressionHole,
  ITX_EXPRESSION_MERGE_KEY,
  itxExpressionStepName,
  parse,
  parseItxExpressionPrefix,
  print,
  type ItxExpression,
  type ItxExpressionInput,
  type ItxExpressionPrefix,
} from "iterate/expression";
import type { StreamEventInput } from "iterate/stream/processor";
import { crossingOneMore, newChain, recordRefusal, type Cause } from "../cause.ts";
import { isConfigPointerMatch, sha256Hex, type Caller } from "../caller.ts";
import { ScheduledAppendInput } from "../stream/scheduled-appends.ts";
import { itxHost } from "../host.ts";
import { actorQuery, describeActor } from "./actor-description.ts";
import { unavailableError } from "../unavailable.ts";
import {
  callOn,
  walkSteps,
  awaitAnswerReleasedIfRejected,
  itxHandleReferenceOf,
} from "./dispatch.ts";
import { SNAPSHOT_REREADS, StaleTable, type RuleSnapshot } from "./rule-snapshots.ts";

export function refuseMoreArguments(finder: string, more: readonly unknown[]): void {
  if (more.length > 0)
    throw codedError(
      "INVALID_INPUT",
      `${finder} takes no argument after its own, and got ${more.length} more`,
    );
}

const BUILT_IN_ROOT_DESCRIPTIONS = {
  whoami: "who this context is: `itx.whoami()` → { path }",
  fetchRoutes:
    "which itx expression a request on this mind's hosts goes to: `fetchRoutes.set(name, { requestMatcher: { url?, headers? }, target, authRequirement?, priority? } | null)` · `list()` · `match({ url, headers })`; the platform serves a match from `route.target`, before the config worker's fetch",
  append: "write events to this log: `itx.append({ type, payload })`",
  appendOffsets:
    "write events to this log and answer their offsets only, not the events: `itx.appendOffsets({ type, payload })` → [offset]",
  schedules:
    "durable future appends: `schedules.set({ key, when, events })` · `schedules.cancel(key)`",
  readEvents: "read this log: `(await itx.readEvents(afterOffset, limit)).events`",
  waitForEvent: "block until an event lands: `waitForEvent({ type, afterOffset, timeoutMs })`",
  cd: "any context of the mind, with every verb: `itx.cd('/').waitForEvent(…)`, `itx.cd('./child').append({ type, payload })`; a jail's bare null refuses what reaches in. A parent's rows bind no child: code at a context is held only by that context's own bare `itx => null`",
  fetch:
    "the internet through the mind's egress: `itx.fetch(new Request(url, { method, headers, body }))`; the method, headers and body go into the Request, and the only second argument is `{ signFor: '<another mind's control-plane hostname>' }`, which sends it signed as this mind",
  rpcStubs: "live values clients lent here: `rpcStubs.list()` · `rpcStubs.get(key)` · `rpcStubs.bind(key, registration)`",
  rewriteRules: "this table, described: `await rewriteRules.list()`",
  contexts:
    "the mind's catalog of its contexts, the most recently active first: `await itx.cd('/').contexts.list({ search?, under?, awake?, limit?, after? })` → [{ path, awake?, lastActivityAt, eventCount, eventTypes, recentTypes, processors, description?, metadata? }], at most `limit` rows (200, never more than 1000); without `after` the rows are the newest slice, and no `after` continues them; to read every context, page in path order from the first page: `after: ''`, then `after: <the last row's path>`, until a page has fewer rows than `limit`; a context describes itself with `itx.append({ type: 'events.iterate.com/itx/described', payload: { description, metadata } })` (metadata folds key by key: a key left out keeps its value, null clears it)",
  facets:
    "a durable facet hosted here: `facets.get(name)` · `facets.abort(name, reason?)` resets that one facet",
  abort:
    "reset this context: its log and storage stay, its in-memory state, facets and sockets go — `itx.abort(reason?)`; another: `itx.cd(path).abort()`",
  newVersion:
    "start this context over at the same path: the log goes on, its masks stay (and with no jail the rules at its own verbs), and its other rules, subscriptions, schedules, facets and their storage start empty — `itx.newVersion(reason?)`; another: `itx.cd(path).newVersion()`",
  subscriptions: "the rows delivered each commit: `subscriptions.list()`",
  processors:
    "hosted processors: `processors.enable(name, spec)`, or `(name, { repo, facet })` from the repo's own package.json · `list()` · `disable(name)`",
  workers: "load code as a stateless worker: `workers.get({ source }).run()`",
  run: 'a fresh confined live run of a script you write as text, returning its RPC value directly: `itx.run("async (itx) => …")`',
  pruneSettledRuns:
    "delete old settled `itx/run-requested` and `itx/run-settled` rows of this context's log, and each `itx/woken` whose next row is another `itx/woken`, a bounded batch a call, to reclaim SQLite pages: `itx.pruneSettledRuns({ afterOffset?, beforeOffset?, limit?, budgetMs? })` → { deleted, scanned, scannedThroughOffset, atEnd, stoppedBy?, heldBy?, dbBytesBefore, dbBytesAfter }; another context: `itx.cd(path).pruneSettledRuns()`. For a member's own session, the mind's published config and the platform: a script is refused. One call stops at `limit` rows (500, at most 1000) or `budgetMs` (1000, at most 5000) and holds the context that long: go on from `scannedThroughOffset` until `atEnd`, and pause between calls for as long as the last call took",
} as const satisfies Record<string, string>;

export type BuiltInRoot = keyof typeof BUILT_IN_ROOT_DESCRIPTIONS;

const CONTEXT_ROOTS = [
  "whoami",
  "append",
  "appendOffsets",
  "abort",
  "newVersion",
  "pruneSettledRuns",
  "readEvents",
  "waitForEvent",
  "cd",
  "facets",
  "subscriptions",
  "processors",
  "schedules",
  "rewriteRules",
  "rpcStubs",
  "workers",
  "run",
] as const satisfies readonly BuiltInRoot[];

const PORTABLE_ROOTS = ["fetch"] as const satisfies readonly BuiltInRoot[];

function roots() {
  if (known) return known;
  const hostRoots = itxHost().roots || {};
  for (const name of Object.keys(hostRoots))
    if (Object.hasOwn(BUILT_IN_ROOT_DESCRIPTIONS, name) || name === "builtins")
      throw new Error(`core-itx host: the root "${name}" is the kernel's own`);
  const hostRootNames = Object.keys(hostRoots);
  known = {
    descriptions: {
      ...BUILT_IN_ROOT_DESCRIPTIONS,
      ...Object.fromEntries(
        Object.entries(hostRoots).map(([name, root]) => [name, root.description]),
      ),
    } as Readonly<Record<string, string>>,
    builtIn: new Set<string>([...Object.keys(BUILT_IN_ROOT_DESCRIPTIONS), ...hostRootNames]),
    context: new Set<string>([
      ...CONTEXT_ROOTS,
      ...hostRootNames.filter((name) => hostRoots[name]!.everyContext),
    ]),
    portable: new Set<string>([
      ...PORTABLE_ROOTS,
      ...hostRootNames.filter((name) => !hostRoots[name]!.ofItsContext),
    ]),
  };
  return known;
}
let known:
  | {
      descriptions: Readonly<Record<string, string>>;
      builtIn: ReadonlySet<string>;
      context: ReadonlySet<string>;
      portable: ReadonlySet<string>;
    }
  | undefined;

export function builtInRootDescriptions(): Readonly<Record<string, string>> {
  return roots().descriptions;
}

export function implicitRootsAt(path: string): ReadonlySet<string> {
  return path === "/" ? roots().builtIn : roots().context;
}

export type ItxExpressionRewriteRule = {
  match: ItxExpressionPrefix;
  target: ItxExpression | null;
  description?: string;
  typescript?: string;
  lentBy?: string;
  byConfig?: true;
};

export const SOURCE_MAX_CHARS = 1 << 20;

const PROXY_VERBS: readonly string[] = ["invoke", "provide", "subscribe", "openSocket"];

export function isBuiltInsRooted(call: ItxExpression): boolean {
  return call[0] === "itx" && call[1] === "builtins";
}

type ItxExpressionPrefixMatch = { unpinnedArgs?: unknown[]; stepsAfterMatch: ItxExpression };

function matchItxExpressionPrefix(
  match: ItxExpressionPrefix,
  call: ItxExpression,
): ItxExpressionPrefixMatch | null {
  let unpinnedArgs: unknown[] | undefined;
  for (let i = 0; i < match.length; i++) {
    const matchStep = match[i];
    const callStep = call[i];
    const final = i === match.length - 1;
    // oxlint-disable-next-line iterate/simple-truthiness-check -- out-of-bounds detection: call[i] is undefined past the call's end, distinct from any present step
    if (callStep === undefined) return null;
    if (typeof matchStep === "string") {
      if (typeof callStep === "string") {
        if (callStep !== matchStep) return null;
      } else if (callStep[0] !== matchStep || !final) return null;
      else unpinnedArgs = callStep.slice(1);
    } else {
      if (typeof callStep === "string" || callStep[0] !== matchStep[0]) return null;
      const pinned = matchStep.slice(1);
      const args = callStep.slice(1);
      if (args.length < pinned.length || !pinned.every((p, k) => jsonEqual(p, args[k])))
        return null;
      const residual = args.slice(pinned.length);
      if (final) unpinnedArgs = residual;
      else if (residual.length > 0) return null;
    }
  }
  return { unpinnedArgs, stepsAfterMatch: call.slice(match.length) };
}

const pinnedArgCount = (match: ItxExpressionPrefix): number =>
  match.reduce<number>((n, step) => n + (Array.isArray(step) ? step.length - 1 : 0), 0);

function pickItxExpressionRewriteRule(
  rules: readonly ItxExpressionRewriteRule[],
  call: ItxExpression,
): { rule: ItxExpressionRewriteRule; match: ItxExpressionPrefixMatch } | null {
  let best: { rule: ItxExpressionRewriteRule; match: ItxExpressionPrefixMatch } | null = null;
  const moreSpecific = (a: ItxExpressionRewriteRule, b: ItxExpressionRewriteRule): boolean =>
    a.match.length !== b.match.length
      ? a.match.length > b.match.length
      : pinnedArgCount(a.match) > pinnedArgCount(b.match);
  for (const rule of rules) {
    const match = matchItxExpressionPrefix(rule.match, call);
    if (match && (!best || moreSpecific(rule, best.rule))) best = { rule, match };
  }
  return best;
}

function fillItxExpressionHoles(
  templateArgs: unknown[],
  unpinnedArgs: unknown[] | undefined,
  target: ItxExpression,
): unknown[] {
  const spelled = print(target, { holes: true });
  const theOneUnpinnedArg = (what: string): unknown => {
    if (unpinnedArgs?.length !== 1)
      throw new Error(
        `${what} in the target ${JSON.stringify(spelled)} takes exactly one argument, got ${unpinnedArgs?.length ?? 0}`,
      );
    return unpinnedArgs[0];
  };
  const fill = (value: unknown): unknown => {
    if (isItxExpressionHole(value)) return theOneUnpinnedArg("a nested `@`");
    if (Array.isArray(value)) return value.map(fill);
    // oxlint-disable-next-line iterate/simple-truthiness-check -- `value` is `unknown`; the typeof separates real objects from primitives (bare truthiness would misroute strings/numbers)
    if (value !== null && typeof value === "object") {
      const template = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (template[ITX_EXPRESSION_MERGE_KEY] === true) {
        const source = theOneUnpinnedArg("`...@`");
        // oxlint-disable-next-line iterate/simple-truthiness-check -- `source` is `unknown` (a caller-supplied arg); the typeof is real validation that it is a mergeable object
        if (source === null || typeof source !== "object" || Array.isArray(source))
          throw new Error(
            `\`...@\` in the target ${JSON.stringify(spelled)} merges an object; the argument is ${JSON.stringify(source)}`,
          );
        Object.assign(out, source);
      }
      for (const [k, v] of Object.entries(template))
        if (k !== ITX_EXPRESSION_MERGE_KEY) out[k] = fill(v);
      return out;
    }
    return value;
  };
  return templateArgs.flatMap((arg) =>
    isItxExpressionHole(arg) ? unpinnedArgs || [] : [fill(arg)],
  );
}

function verbWithAHole(verb: ItxExpression): ItxExpression {
  const last = verb.at(-1);
  return typeof last === "string" ? [...verb.slice(0, -1), [last, { "@": true }]] : verb;
}

function filledInOrName(
  name: ItxExpression | null,
  called: ItxExpression | null,
): ItxExpression | null {
  const withHole = called && (called.map(mergeHoleKept) as ItxExpression);
  if (!name || !called) return withHole || name;
  const last = name.at(-1);
  const handedOn: ItxExpression =
    typeof last === "string"
      ? [...name.slice(0, -1), [last, { "@": true }]]
      : [...name, ["", { "@": true }]];
  return jsonEqual(called, handedOn) ? name : withHole;
}

function mergeHoleKept(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(mergeHoleKept);
  if (!(value instanceof Object) || isItxExpressionHole(value)) return value;
  const { "@": hole, ...pinned } = value as Record<string, unknown>;
  const kept = Object.fromEntries(Object.entries(pinned).map(([k, v]) => [k, mergeHoleKept(v)]));
  return hole === true ? { ...kept, [ITX_EXPRESSION_MERGE_KEY]: true } : kept;
}

function applyItxExpressionRewriteRule(
  target: ItxExpression,
  match: ItxExpressionPrefixMatch,
): ItxExpression {
  const { unpinnedArgs, stepsAfterMatch } = match;
  const last = target.at(-1);
  if (Array.isArray(last) && containsItxExpressionHole(last))
    return [
      ...target.slice(0, -1),
      [last[0], ...fillItxExpressionHoles(last.slice(1), unpinnedArgs, target)],
      ...stepsAfterMatch,
    ];
  if (!unpinnedArgs) return [...target, ...stepsAfterMatch];
  return typeof last === "string"
    ? [...target.slice(0, -1), [last, ...unpinnedArgs], ...stepsAfterMatch]
    : [...target, ["", ...unpinnedArgs], ...stepsAfterMatch];
}

export function resolveItxExpression(
  rules: () => readonly ItxExpressionRewriteRule[],
  call: ItxExpression,
  implicitRoots: ReadonlySet<string>,
  onRule?: (rule: ItxExpressionRewriteRule) => void,
): ItxExpression[] {
  const chain: ItxExpression[] = [call];
  let current = call;
  let rulesList: readonly ItxExpressionRewriteRule[] | undefined;
  for (let rewrites = 0; ; rewrites++) {
    if (isBuiltInsRooted(current)) return chain;
    if (rewrites >= REWRITE_BUDGET)
      throw new Error(
        `itx-expression rewriting exceeded depth ${String(REWRITE_BUDGET)} — self-referential rule?`,
      );
    const root = itxExpressionStepName(current[1]);
    const implicit = current[0] === "itx" && !!root && implicitRoots.has(root);
    const winner =
      current[0] === "itx" ? pickItxExpressionRewriteRule((rulesList ||= rules()), current) : null;
    const yields = !!winner && winner.rule.match.length === 1 && !!winner.rule.target && implicit;
    if (winner && !yields) {
      if (!winner.rule.target)
        throw codedError(
          "NO_ITX_EXPRESSION_MATCH",
          `${JSON.stringify(print(current))} is masked: the rule at ${JSON.stringify(print(winner.rule.match))} is null (default-deny; provide a target)`,
        );
      onRule?.(winner.rule);
      current = applyItxExpressionRewriteRule(winner.rule.target, winner.match);
      chain.push(current);
      continue;
    }
    if (implicit) {
      current = ["itx", "builtins", ...current.slice(1)];
      chain.push(current);
      return chain;
    }
    throw codedError(
      "NO_ITX_EXPRESSION_MATCH",
      `no rewrite rule matches ${JSON.stringify(print(current))} (default-deny; configure a rule first)`,
    );
  }
}

export function fixedPointOf(
  rules: () => readonly ItxExpressionRewriteRule[],
  call: ItxExpression,
  implicitRoots: ReadonlySet<string>,
): ItxExpression | undefined {
  try {
    return resolveItxExpression(rules, call, implicitRoots).at(-1);
  } catch {
    return undefined;
  }
}

/** The rules leave this expression to its built-in, and no rule reaches a call under it: a call
 *  under it is the built-in's own, whoever carries it. */
export function leftToTheBuiltIn(
  rules: readonly ItxExpressionRewriteRule[],
  call: ItxExpression,
  implicitRoots: ReadonlySet<string>,
): boolean {
  const fixedPoint = fixedPointOf(() => rules, call, implicitRoots);
  return (
    !!fixedPoint &&
    print(fixedPoint) === print(["itx", "builtins", ...call.slice(1)]) &&
    !rules.some(
      ({ match }) =>
        match.length > call.length && !!matchItxExpressionPrefix(match.slice(0, call.length), call),
    )
  );
}

const IDENTITY_ROOTS: ReadonlySet<string> = new Set(["whoami"]);

export function entersOwnRoot(call: ItxExpression): boolean {
  const root = itxExpressionStepName(withoutBuiltIns(call)[0]);
  return (
    !!root &&
    roots().context.has(root) &&
    root !== "cd" &&
    root !== "workers" &&
    root !== "run" &&
    !IDENTITY_ROOTS.has(root)
  );
}

export function entersPortableRoot(call: ItxExpression): boolean {
  return roots().portable.has(itxExpressionStepName(withoutBuiltIns(call)[0]) || "");
}

const withoutBuiltIns = (call: ItxExpression): ItxExpression =>
  isBuiltInsRooted(call) ? call.slice(2) : call.slice(1);

function runsThePublishedConfig(
  rules: readonly ItxExpressionRewriteRule[],
  fixedPoint: ItxExpression,
): boolean {
  const steps = withoutBuiltIns(fixedPoint);
  return rules.some((rule) => {
    if (!rule.target || !isConfigPointerMatch(rule.match)) return false;
    const target = withoutBuiltIns(rule.target);
    return jsonEqual(target, steps.slice(0, target.length));
  });
}

function workerGetStepOfConfigRule(
  rule: ItxExpressionRewriteRule,
): { cd?: string; getStep: [string, ...unknown[]] } | null {
  if (!rule.byConfig || !rule.target) return null;
  const steps = withoutBuiltIns(rule.target);
  let i = 0;
  let cd: string | undefined;
  const first = steps[0];
  if (Array.isArray(first) && first[0] === "cd" && first.length === 2 && typeof first[1] === "string") {
    cd = first[1];
    i = 1;
  }
  const getStep = steps[i + 1];
  if (
    steps[i] !== "workers" ||
    !Array.isArray(getStep) ||
    getStep[0] !== "get" ||
    getStep.length !== 2 ||
    containsItxExpressionHole(getStep)
  )
    return null;
  return { cd, getStep };
}

export function normalizeRewriteRuleConfigured(
  payload: RewriteRuleConfigured & { ifTarget?: ItxExpressionInput | null },
): {
  match: ItxExpression;
  target: ItxExpression | null;
  description?: string;
  typescript?: string;
  lentBy?: string;
  ifTarget?: ItxExpression | null;
} {
  const matchPrefix = parseItxExpressionPrefix(payload.match);
  const d = payload.description;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- wire-fed: a present non-string (a number, an object) must be refused where the event is normalized, not coerced
  if (d && (typeof d !== "string" || d.length > 500))
    throw new Error("a rewrite rule's description is one line: a string of at most 500 chars");
  const by = payload.lentBy;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- wire-fed, as the description: a present non-string must be refused where the event is normalized, not coerced
  if (by && (typeof by !== "string" || by.length > 200))
    throw new Error(
      "a rewrite rule's lentBy is the grant that lent it: a string of at most 200 chars",
    );
  const ts = payload.typescript;
  if (ts !== undefined && (typeof ts !== "string" || ts.length > 16_384 || !/\binterface\s+Actor\b/.test(ts)))
    throw new Error("typescript must declare interface Actor in at most 16384 characters");
  const description = {
    ...(payload.description && { description: payload.description }),
    ...(ts && { typescript: ts }),
  };
  const lender = payload.lentBy ? { lentBy: payload.lentBy } : {};
  if (matchPrefix[0] !== "itx")
    throw new Error(
      `a rewrite rule's match must be rooted at "itx" (every call starts there — ${JSON.stringify(print(matchPrefix))} could never match one)`,
    );
  if (containsItxExpressionHole(matchPrefix))
    throw new Error(
      `\`@\` (the caller's input) is legal only in a rewrite rule's target, not its match (${JSON.stringify(print(matchPrefix))})`,
    );
  const firstName = itxExpressionStepName(matchPrefix[1]);
  if (firstName === "builtins")
    throw new Error(
      `a rewrite rule's match may not be rooted at "itx.builtins" — the reserved root is the fixed point every call rewrites TO, never a name a rule claims (${JSON.stringify(print(matchPrefix))})`,
    );
  if (firstName && PROXY_VERBS.includes(firstName))
    throw new Error(
      `a rewrite rule's match may not start with the proxy's own verb "${firstName}" (${PROXY_VERBS.join(", ")}): the dotted surface never hands those to the table, so the rule could fire from a string invoke but never from the sugar`,
    );
  const targetExpression =
    // oxlint-disable-next-line iterate/simple-truthiness-check -- payload.target is `string | ItxExpression | null`; its null is the explicit mask sentinel (default-deny), distinct from a malformed empty-string target that normalization must still reject
    payload.target === null ? null : normalizedItxExpression(payload.target, { holes: true });
  if (targetExpression && targetExpression[0] !== "itx")
    throw new Error(
      `a rewrite rule's target must be rooted at "itx" (a bare built-in root is unspellable — targets resolve through the rules; the physical spelling is "itx.builtins.…")`,
    );
  if (targetExpression && targetExpression.slice(0, -1).some(containsItxExpressionHole))
    throw new Error(
      `\`@\` (the caller's input) is legal only in the target's FINAL step — ${JSON.stringify(print(targetExpression, { holes: true }))} holds it earlier`,
    );
  const chars = targetExpression ? JSON.stringify(targetExpression).length : 0;
  if (chars > SOURCE_MAX_CHARS)
    throw codedError(
      "FACET_SOURCE_TOO_LARGE",
      `a rewrite rule's target is ${chars} chars, over the ${SOURCE_MAX_CHARS}-char ceiling — every context that resolves through this table reads it in a snapshot: load the source from a producer expression with a cacheKey`,
    );
  if (!("ifTarget" in payload))
    return { match: matchPrefix, target: targetExpression, ...description, ...lender };
  // oxlint-disable-next-line iterate/simple-truthiness-check -- a PRESENT key with an undefined value (reachable over capnweb, never JSON) is malformed and refused loudly here; folding it into the null sentinel would silently turn a handle's undo into a mask-lift
  if (payload.ifTarget === undefined)
    throw new Error(
      "a rewrite rule's ifTarget is an itx expression or null (the mask sentinel), never undefined",
    );
  const ifTarget =
    // oxlint-disable-next-line iterate/simple-truthiness-check -- like `target` above: null is the explicit sentinel (compare against a masked, null-target row), distinct from a malformed empty-string ifTarget that normalization must still parse and reject
    payload.ifTarget === null ? null : normalizedItxExpression(payload.ifTarget, { holes: true });
  return { match: matchPrefix, target: targetExpression, ...description, ...lender, ifTarget };
}

export function rulesChangeNeedsCommitWait(
  before: Readonly<Record<string, ItxExpressionRewriteRule>>,
  after: Readonly<Record<string, ItxExpressionRewriteRule>>,
  implicitRoots: ReadonlySet<string>,
  takenAway: readonly ItxExpressionPrefix[] = [],
): boolean {
  if (before === after) return false;
  const changed = Object.entries(before).some(
    ([key, old]) =>
      !after[key] ||
      !jsonEqual(old.target, after[key].target) ||
      (old.byConfig && !after[key].byConfig),
  );
  const rulesBefore = Object.values(before);
  return (
    changed ||
    Object.entries(after).some(
      ([key, next]) =>
        !before[key] &&
        (next.match.length === 1
          ? !next.target
          : !!fixedPointOf(() => rulesBefore, next.match, implicitRoots) ||
            takenAway.some((match) => matchItxExpressionPrefix(match, next.match))),
    )
  );
}

export function namesTakenAway(
  before: Readonly<Record<string, ItxExpressionRewriteRule>>,
  after: Readonly<Record<string, ItxExpressionRewriteRule>>,
): ItxExpressionPrefix[] {
  return Object.entries(before)
    .filter(([key, old]) => {
      if (!old.target || jsonEqual(old.target, after[key]?.target)) return false;
      const root = isBuiltInsRooted(old.target) ? itxExpressionStepName(old.target[2]) : undefined;
      return !root || roots().portable.has(root) || root === "cd" || root === "workers";
    })
    .map(([, old]) => old.match);
}

type RpcStubCensusRows = {
  rules: readonly ItxExpressionRewriteRule[];
  subscriptions: Readonly<Record<string, { target: ItxExpression }>>;
  fetchRoutes: Readonly<Record<string, { target: ItxExpression }>>;
  implicitRoots: ReadonlySet<string>;
};

export function rowsNamingRpcStub(args: RpcStubCensusRows & { rpcStubKey: string }): {
  ruleUnsets: { match: ItxExpressionPrefix; ifTarget: ItxExpression }[];
  subscriptionNames: string[];
  fetchRouteNames: string[];
} {
  const { rpcStubKey, rules, subscriptions, fetchRoutes, implicitRoots } = args;
  const names = (target: ItxExpression | null | undefined): boolean =>
    !!target && builtInsGetStep(target, "rpcStubs")?.[1] === rpcStubKey;
  const through = (table: readonly ItxExpressionRewriteRule[], target: ItxExpression) =>
    fixedPointOf(() => table, target, implicitRoots);
  const direct = rules.filter((rule) => names(rule.target));
  const remaining = rules.filter((rule) => !direct.includes(rule));
  const namesThroughRemaining = (target: ItxExpression) => names(through(remaining, target));
  const indirect = remaining.filter((rule) => rule.target && namesThroughRemaining(rule.target));
  const unsetRules = [...direct, ...indirect];
  const survivingRules = rules.filter((rule) => !unsetRules.includes(rule));
  const reachesOnlyRpcStub = (target: ItxExpression): boolean => {
    if (!names(through(rules, target))) return false;
    const afterwards = through(survivingRules, target);
    return !afterwards || names(afterwards);
  };
  return {
    ruleUnsets: unsetRules.map((rule) => ({
      match: rule.match,
      ifTarget: rule.target!,
    })),
    subscriptionNames: Object.keys(subscriptions).filter((name) =>
      namesThroughRemaining(subscriptions[name]!.target),
    ),
    fetchRouteNames: Object.keys(fetchRoutes).filter((name) =>
      reachesOnlyRpcStub(fetchRoutes[name]!.target),
    ),
  };
}

function admitLoadedCodeExpression(
  expression: ItxExpression,
  from: string,
  rowsAreTheConfigs = false,
): void {
  let at = from;
  for (const step of expression) {
    const name = typeof step === "string" ? step : step[0];
    if (name === "builtins")
      throw codedError(
        "FORBIDDEN",
        `"itx.builtins" is not a loaded worker's word — this context's rows say what its code may spell (${JSON.stringify(print(expression, { holes: true }))})`,
      );
    if (Array.isArray(step))
      for (const arg of step.slice(1)) {
        if (at !== "/" && typeof arg === "object" && !!arg && "signingSecret" in arg)
          throw codedError(
            "FORBIDDEN",
            `a webhook's signing secret is named only at the mind's root, and ${JSON.stringify(at)} is below it`,
          );
        if (isSourceSpec(arg)) {
          const sourceExpression = workerSourceExpressionOf(arg.source);
          if (sourceExpression && namesAWorker(arg)) admitWorkerName(sourceExpression);
          else if (sourceExpression) admitLoadedCodeExpression(sourceExpression, at);
        }
        if (!rowsAreTheConfigs) for (const event of rowEventsIn(arg)) admitLoadedCodeRow(event, at);
      }
    if (Array.isArray(step) && step[0] === "cd" && typeof step[1] === "string")
      at = resolveContextPath(at, step[1]);
  }
}

function rowEventsIn(arg: unknown, depth = 0): { type: string; payload?: unknown }[] {
  if (!(typeof arg === "object" && !!arg) || depth > 8) return [];
  if (ArrayBuffer.isView(arg)) return [];
  const fields = new Map<string, unknown>(Object.entries(arg));
  const type = fields.get("type");
  const payload = fields.get("payload");
  // A row's payload is an object: one with a string payload is a quoted line of a log, the
  // caller's data.
  const own =
    typeof type === "string" &&
    type.startsWith("events.iterate.com/itx/") &&
    typeof payload === "object" &&
    !!payload
      ? [{ type, payload }]
      : [];
  return [...own, ...[...fields.values()].flatMap((value) => rowEventsIn(value, depth + 1))];
}

type WorkerSpecShape = { source?: unknown; cacheKey?: unknown };

function workerSourceExpressionOf(source: ItxExpressionInput): ItxExpression | null {
  try {
    const expression = normalizedItxExpression(source);
    return expression[0] === "itx" ? expression : null;
  } catch {
    return null;
  }
}

const isSourceSpec = (arg: unknown): arg is WorkerSpecShape & { source: ItxExpressionInput } =>
  typeof arg === "object" &&
  !!arg &&
  "source" in arg &&
  (typeof arg.source === "string" || Array.isArray(arg.source));

export const namesAWorker = <Spec extends WorkerSpecShape>(
  spec: Spec,
): spec is Spec & { source: ItxExpressionInput } =>
  !spec.cacheKey && (typeof spec.source === "string" || Array.isArray(spec.source));

function admitWorkerName(name: ItxExpression): void {
  for (const step of name.slice(1)) {
    const readsRules =
      typeof step === "string"
        ? step !== "builtins"
        : step[0] === "cd" && step.length === 2 && typeof step[1] === "string";
    if (!readsRules)
      throw codedError(
        "FORBIDDEN",
        `a worker's name only reads rules — property steps and cd(path) — and ${JSON.stringify(print(name, { holes: true }))} does more: give a source you produce its cacheKey`,
      );
  }
}

export function admitLoadedCodeRow(event: { type: string; payload?: unknown }, landsAt: string): void {
  if (event.type === "events.iterate.com/itx/schedule-set") {
    for (const occurrence of v.parse(ScheduledAppendInput, event.payload).events)
      admitLoadedCodeRow(occurrence, landsAt);
    return;
  }
  if (
    event.type !== "events.iterate.com/itx/rewrite-rule-configured" &&
    event.type !== "events.iterate.com/itx/subscription-configured" &&
    event.type !== "events.iterate.com/itx/ingress-configured"
  )
    return;
  const payload = event.payload as { target?: unknown } | undefined;
  if (
    event.type === "events.iterate.com/itx/rewrite-rule-configured" &&
    payload &&
    Object.hasOwn(payload, "ifTarget")
  )
    throw codedError(
      "FORBIDDEN",
      "loaded code removes no row (`ifTarget`): the name would answer from beneath it again — write `target: null` to mask it",
    );
  const target = payload?.target;
  if (!target) return;
  if (typeof target !== "string" && !Array.isArray(target)) return;
  const expression = normalizedItxExpression(target as ItxExpressionInput, { holes: true });
  if (isOwnLendRow(event, expression)) return;
  admitLoadedCodeExpression(expression, landsAt);
}

function isOwnLendRow(event: { type: string; payload?: unknown }, target: ItxExpression): boolean {
  const lent = builtInsGetStep(target, "rpcStubs");
  if (!lent || lent.length !== 2 || target.length !== 4) return false;
  const [, key] = lent;
  const fields = new Map<string, unknown>(Object.entries(Object(event.payload)));
  if (event.type === "events.iterate.com/itx/subscription-configured") {
    const name = fields.get("name");
    return typeof name === "string" && key === `subscription:${name}`;
  }
  if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") return false;
  const match = fields.get("match");
  if (typeof match !== "string" && !Array.isArray(match)) return false;
  try {
    return key === canonicalItxExpressionPrefix(match);
  } catch {
    return false;
  }
}

export function admitRowsOfCall(
  caller: Caller,
  events: readonly { type: string; payload?: unknown }[],
  landsAt: string,
): void {
  if ((!caller.app || caller.config) && !caller.runsRow) return;
  for (const event of events) admitLoadedCodeRow(event, landsAt);
}

export function refuseLiftingAJail(
  events: readonly StreamEventInput[],
  rules: Readonly<Record<string, ItxExpressionRewriteRule>>,
  caller: Caller,
): void {
  if (caller.principal || !rules.itx || rules.itx.target) return;
  for (const event of events) {
    if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") continue;
    const payload = event.payload as { match: ItxExpressionPrefix; target: ItxExpression | null };
    if (payload.match.length === 1 && (payload.target || Object.hasOwn(payload, "ifTarget")))
      throw codedError(
        "FORBIDDEN",
        "this context is a jail (a bare `itx ⇒ null`): only a member's session re-points or removes it, never code",
      );
  }
}

export function refuseSelfLoopRow(
  row: { match: ItxExpression; target: ItxExpression | null },
  ownPath: string,
): void {
  if (row.match.length !== 1 || !row.target) return;
  const cdStep = row.target[1] === "builtins" ? row.target[2] : row.target[1];
  if (!Array.isArray(cdStep) || cdStep[0] !== "cd" || typeof cdStep[1] !== "string") return;
  if (resolveContextPath(ownPath, cdStep[1]) === ownPath)
    throw new Error(
      `a bare itx row may not name its own context: "itx ⇒ ${print(row.target, { holes: true })}" at ${JSON.stringify(ownPath)} would route every call back to itself`,
    );
}

export function builtInsGetStep(
  resolved: ItxExpression,
  registry: "facets" | "rpcStubs",
): [method: "get", name: string, ...args: unknown[]] | undefined {
  const getStep = resolved[3];
  return resolved[1] === "builtins" &&
    resolved[2] === registry &&
    Array.isArray(getStep) &&
    getStep[0] === "get" &&
    typeof getStep[1] === "string"
    ? (getStep as [method: "get", name: string, ...args: unknown[]])
    : undefined;
}

export function rpcStubKeysNamed(args: RpcStubCensusRows): Set<string> {
  const { rules, subscriptions, fetchRoutes, implicitRoots } = args;
  const keys = new Set<string>();
  const add = (target: ItxExpression): void => {
    const resolved = fixedPointOf(() => rules, target, implicitRoots);
    const getStep = resolved && builtInsGetStep(resolved, "rpcStubs");
    if (getStep) keys.add(getStep[1]);
  };
  for (const rule of rules) if (rule.target) add(rule.target);
  for (const row of Object.values(subscriptions)) add(row.target);
  for (const row of Object.values(fetchRoutes)) add(row.target);
  return keys;
}

export const REWRITE_BUDGET = 32;

/** The context that a script run at `ownPath` lands on, from what its `itx.run` resolves to: its
 *  own (`itx.builtins.run`), another's (`itx.builtins.cd(<path>).run`, a jail's form), or null when
 *  the run goes to no context's own run. */
export function runContextOf(ownPath: string, resolvedRun: ItxExpression): string | null {
  const [, builtins, step, run, ...rest] = resolvedRun;
  if (builtins !== "builtins" || rest.length > 0) return null;
  if (run === undefined) return itxExpressionStepName(step) === "run" ? ownPath : null;
  return Array.isArray(step) &&
    step[0] === "cd" &&
    typeof step[1] === "string" &&
    itxExpressionStepName(run) === "run"
    ? resolveContextPath(ownPath, step[1])
    : null;
}

export async function describeRewriteRules(args: {
  rules: readonly ItxExpressionRewriteRule[];
  implicitRoots: ReadonlySet<string>;
  path: string;
  depth: number;
  inherit: (path: string, depth: number) => Promise<RewriteRuleListEntry[]>;
}): Promise<RewriteRuleListEntry[]> {
  const { rules, implicitRoots, path: ownPath, depth } = args;
  const own = rules.map((rule): RewriteRuleListEntry => ({
    match: print(rule.match),
    target: rule.target && print(rule.target, { holes: true }),
    description: rule.description,
    ...(rule.typescript && { typescript: rule.typescript }),
    lentBy: rule.lentBy,
    ...(rule.byConfig && { byConfig: true as const }),
    context: ownPath,
  }));
  const claimed = new Set(own.map((row) => row.match));
  const implicit = (implicitHere: Iterable<string>): RewriteRuleListEntry[] =>
    [...implicitHere]
      .filter((root) => !claimed.has(`itx.${root}`))
      .map((root) => ({
        match: `itx.${root}`,
        target: `itx.builtins.${root}`,
        description: builtInRootDescriptions()[root],
        context: ownPath,
      }));
  const bare = rules.find((rule) => rule.match.length === 1);
  if (bare && !bare.target) return own;
  const rows = [...own, ...implicit(implicitRoots)];
  if (!bare?.target) return rows;
  let target: ItxExpression;
  try {
    target = resolveItxExpression(() => rules, bare.target, args.implicitRoots).at(-1)!;
  } catch (error) {
    if (errorCode(error) === "NO_ITX_EXPRESSION_MATCH") return rows;
    throw error;
  }
  if (target.length === 2 && target[1] === "builtins")
    return [
      ...rows,
      ...implicit(
        Object.keys(builtInRootDescriptions()).filter((root) => !implicitRoots.has(root)),
      ),
    ];
  const cdStep = target[2];
  if (
    depth <= 0 ||
    target.length !== 3 ||
    target[1] !== "builtins" ||
    !Array.isArray(cdStep) ||
    cdStep[0] !== "cd" ||
    typeof cdStep[1] !== "string"
  )
    return rows;
  const there = resolveContextPath(ownPath, cdStep[1]);
  if (there === ownPath) return rows;
  const forwarded = (spelling: string): boolean => {
    if (spelling === "itx") return false;
    let call: ItxExpression;
    try {
      call = parse(spelling);
    } catch {
      return false;
    }
    const root = itxExpressionStepName(call[1]);
    if (root && implicitRoots.has(root)) return false;
    return pickItxExpressionRewriteRule(rules, call)?.rule === bare;
  };
  const inherited = await args.inherit(there, depth - 1);
  return [...rows, ...inherited.filter((row) => forwarded(row.match))];
}

type ResolverReach = {
  recordLoopLimit: (path: string, cause: Cause, message: string) => void;
  snapshotOf: (path: string) => Promise<Pick<RuleSnapshot, "rules" | "readAt" | "expiresAt">>;
  heldSnapshotOf?: (
    path: string,
  ) => Pick<RuleSnapshot, "rules" | "version" | "readAt" | "expiresAt"> | undefined;
  snapshotAhead?: (path: string) => void;
  located: (
    path: string,
    expression: ItxExpression,
    args: unknown[],
    caller: Caller,
  ) => Promise<unknown>;
  workersOf: (
    path: string,
    caller: Caller,
    hops: number,
    vouched: boolean,
    byConfigRow?: boolean,
  ) => unknown;
  runOf?: (path: string, caller: Caller) => unknown;
};

const tablesCrossed = new Map<string, readonly string[]>();

function rememberCrossed(crossing: string, paths: readonly string[]): void {
  tablesCrossed.delete(crossing);
  tablesCrossed.set(crossing, paths);
  if (tablesCrossed.size > 1_000) tablesCrossed.delete(tablesCrossed.keys().next().value!);
}

function crossingOf(path: string, expression: ItxExpression): string {
  const step = expression[1];
  const name = itxExpressionStepName(step) || "";
  const there = name === "cd" && Array.isArray(step) && typeof step[1] === "string" ? step[1] : "";
  return JSON.stringify([path, name, there]);
}

export class ItxExpressionResolver {
  get #builtIns(): Record<string, unknown> {
    return (this.#builtInsBuilt ??= this.#buildBuiltIns());
  }
  readonly #buildBuiltIns: () => Record<string, unknown>;
  #builtInsBuilt?: Record<string, unknown>;
  readonly #rewriteRules: (() => readonly ItxExpressionRewriteRule[]) | undefined;
  readonly #path: string;
  readonly #caller: () => Caller;
  readonly #reach: ResolverReach;

  constructor(args: {
    builtIns: Record<string, unknown> | (() => Record<string, unknown>);
    rewriteRules?: () => readonly ItxExpressionRewriteRule[];
    path: string;
    caller: () => Caller;
    reach: ResolverReach;
  }) {
    const { builtIns } = args;
    this.#buildBuiltIns = typeof builtIns === "function" ? builtIns : () => builtIns;
    this.#rewriteRules = args.rewriteRules;
    this.#path = args.path;
    this.#caller = args.caller;
    this.#reach = args.reach;
  }

  #admit(expression: ItxExpression): void {
    const caller = this.#caller();
    if (caller.app && !caller.path)
      admitLoadedCodeExpression(expression, this.#path, caller.config === true);
  }

  resolve(call: ItxExpressionInput): ItxExpression[] {
    if (!this.#rewriteRules) throw new Error("a stateless resolver has no table of its own");
    const expression = normalizedItxExpression(call);
    this.#admit(expression);
    return resolveItxExpression(this.#rewriteRules, expression, implicitRootsAt(this.#path));
  }

  async invoke(call: ItxExpressionInput, ...extraArgs: unknown[]): Promise<unknown> {
    try {
      const query = !extraArgs.length && actorQuery(typeof call === "string" ? parse(call) : call);
      if (query) {
        const { base, name } = query;
        const rows = await this.invoke([...base, "rewriteRules", ["forScripts"]]) as RewriteRuleListEntry[];
        // A named actor owns its RPC properties. Only registered names and namespaces
        // (including masked rows) belong to the directory.
        const parent = name.slice(0, name.lastIndexOf("."));
        if (rows.some(r => r.match === parent && r.target && r.typescript) &&
            !rows.some(r => r.match === name || r.match.startsWith(name + ".")))
          return (await this.#dispatch(call, extraArgs)).value;
        return await describeActor(name, rows, async (actor) =>
          (await this.invoke([...base, ["describe", actor]])) as string,
        );
      }
      return (await this.#dispatch(call, extraArgs)).value;
    } catch (error) {
      recordRefusal(error, (cause, message) =>
        this.#reach.recordLoopLimit(this.#path, cause, message),
      );
      throw error;
    }
  }

  async evaluate(
    call: ItxExpression,
  ): Promise<{ value: unknown; validUntil: number; routedTo: string }> {
    const { value, validUntil, route } = await this.#dispatch(call, []);
    const ran = route.kind === "located" ? route.expression : route.fixedPoint;
    return { value, validUntil, routedTo: JSON.stringify([route.at, ran]) };
  }

  async namedWorker(
    call: ItxExpressionInput,
  ): Promise<{ at: string; spec: unknown; vouched: boolean; validUntil: number }> {
    const name = normalizedItxExpression(call);
    admitWorkerName(name);
    const { route, rules, validUntil } = await this.#route(name, []);
    const getStep = route.kind === "walked" ? route.fixedPoint[3] : undefined;
    const publishing =
      route.kind === "walked"
        ? rules.filter(
            (rule) =>
              !!rule.target &&
              jsonEqual(withoutBuiltIns(rule.target), withoutBuiltIns(route.fixedPoint)),
          )
        : [];
    if (
      route.kind !== "walked" ||
      route.fixedPoint.length !== 4 ||
      route.fixedPoint[2] !== "workers" ||
      !Array.isArray(getStep) ||
      getStep[0] !== "get" ||
      publishing.length === 0
    )
      throw codedError(
        "NO_ITX_EXPRESSION_MATCH",
        `${JSON.stringify(print(name))} names no worker: no rule it resolves through is itx.builtins.workers.get(spec)`,
      );
    return {
      at: route.at,
      spec: getStep[1],
      vouched: publishing.some((rule) => isConfigPointerMatch(rule.match)),
      validUntil,
    };
  }

  async publishedConfigCall(
    call: ItxExpressionInput,
  ): Promise<{ scope: string | undefined; validUntil: number }> {
    const routed = await this.#route(call, []).catch((error: unknown) => {
      if (errorCode(error) !== "NO_ITX_EXPRESSION_MATCH") throw error;
      return undefined;
    });
    if (!routed) return { scope: undefined, validUntil: 0 };
    const { route, rules, validUntil } = routed;
    if (route.kind !== "walked" || itxExpressionStepName(route.fixedPoint[2]) !== "workers")
      return { scope: undefined, validUntil };
    const steps = withoutBuiltIns(route.fixedPoint);
    const past = rules.flatMap((rule) => {
      if (!rule.target || !isConfigPointerMatch(rule.match)) return [];
      const target = withoutBuiltIns(rule.target);
      return jsonEqual(target, steps.slice(0, target.length)) ? [steps.slice(target.length)] : [];
    })[0];
    // `<where it is published>/<which call>`. The first part alone says whose isolate a loaded
    // worker may share (mind-worker `prepareConfinedWorker`): the call holds a commit, and a
    // commit in a LOADER id is a new billed Dynamic Worker for code that did not change.
    return {
      scope:
        past &&
        `${await sha256Hex(JSON.stringify([route.at]))}/${await sha256Hex(JSON.stringify([route.at, past]))}`,
      validUntil,
    };
  }

  async #dispatch(call: ItxExpressionInput, extraArgs: unknown[]) {
    const readFirst = new Set<string>();
    for (let routes = 0; routes < SNAPSHOT_REREADS; routes++) {
      const routed = await this.#route(call, extraArgs, readFirst);
      const { route } = routed;
      let { validUntil } = routed;
      if (Date.now() >= validUntil) continue;
      const unasked =
        route.kind === "located" ? await this.#facetHandleUnasked(call, route) : undefined;
      if (unasked && Date.now() >= unasked.validUntil) continue;
      let value: unknown;
      if (unasked) value = unasked.value;
      else if (route.kind === "located")
        try {
          value = await this.#reach.located(
            route.at,
            route.expression,
            route.extraArgs,
            route.caller,
          );
        } catch (error) {
          if (!(error instanceof StaleTable) || !route.caller.ifTable) throw error;
          readFirst.add(route.at);
          continue;
        }
      else value = await this.#walk(route.builtIns, route.fixedPoint, route.extraArgs);
      if (unasked) validUntil = Math.min(validUntil, unasked.validUntil);
      return { value, validUntil, route };
    }
    throw unavailableError(
      "overloaded",
      `${JSON.stringify(print(normalizedItxExpression(call)))}: the rule snapshots it resolves through expired ${SNAPSHOT_REREADS} times before it could run`,
    );
  }

  #endedSnapshotOf(path: string) {
    const held = this.#reach.heldSnapshotOf?.(path);
    return held && Date.now() >= held.expiresAt ? held : undefined;
  }

  async #facetHandleUnasked(
    call: ItxExpressionInput,
    route: { at: string; expression: ItxExpression; extraArgs: unknown[]; caller: Caller },
  ): Promise<{ value: unknown; validUntil: number } | undefined> {
    const { expression } = route;
    const get = expression[2];
    if (
      route.extraArgs.length > 0 ||
      expression.length !== 3 ||
      expression[1] !== "facets" ||
      !Array.isArray(get) ||
      get.length !== 2 ||
      get[0] !== "get" ||
      typeof get[1] !== "string"
    )
      return undefined;
    try {
      const crossing = crossingOf(this.#path, normalizedItxExpression(call));
      const crossed = tablesCrossed.get(crossing) || [];
      if (!crossed.includes(route.at)) rememberCrossed(crossing, [...crossed, route.at]);
      const ended = this.#reach.snapshotAhead && this.#endedSnapshotOf(route.at);
      if (ended) this.#reach.snapshotAhead?.(route.at);
      const snapshot = ended || (await this.#reach.snapshotOf(route.at));
      const fixedPoint = resolveItxExpression(
        () => snapshot.rules,
        expression,
        implicitRootsAt(route.at),
      ).at(-1)!;
      if (print(fixedPoint) !== print(["itx", "builtins", "facets", get])) return undefined;
      return {
        value: itxHandleReferenceOf(expression),
        validUntil: ended ? Date.now() + ENDED_TABLE_HANDLE_MS : snapshot.expiresAt,
      };
    } catch {
      return undefined; // the context says what is wrong
    }
  }

  async #route(call: ItxExpressionInput, extraArgs: unknown[], readFirst?: ReadonlySet<string>) {
    let expression = normalizedItxExpression(call);
    const last = expression.at(-1);
    if (extraArgs.length > 0 && typeof last === "string" && expression.length > 1) {
      expression = [...expression.slice(0, -1), [last, ...extraArgs]];
      extraArgs = [];
    }
    this.#admit(expression);
    const caller = this.#caller();
    const origin = caller.path || this.#path;
    const walked = (builtIns: Record<string, unknown>, fixedPoint: ItxExpression, at: string) =>
      ({ kind: "walked", builtIns, fixedPoint, extraArgs, at }) as const;
    const located = (there: string, target: ItxExpression, callerThere: Caller) =>
      ({
        kind: "located",
        at: there,
        expression: target,
        extraArgs,
        caller: callerThere,
      }) as const;
    const own = () => located(this.#path, expression, caller);
    const crossing = crossingOf(this.#path, expression);
    const crossedBefore = tablesCrossed.get(crossing) || [];
    tablesCrossed.delete(crossing);
    for (const path of crossedBefore)
      if (this.#reach.snapshotAhead) this.#reach.snapshotAhead(path);
      else void this.#reach.snapshotOf(path).catch(() => undefined);
    const crossed: string[] = [];
    const remembered = <Routed>(routed: Routed): Routed => {
      if (crossed.length > 1) rememberCrossed(crossing, crossed);
      return routed;
    };
    let validUntil = Infinity;
    let readAt = Infinity;
    let at = this.#path;
    let entered = expression;
    let cause = caller.cause || newChain("a call");
    let configChosenGet: ItxExpression[number] | undefined;
    for (let hops = 0; ; hops++) {
      const liveRules = at === this.#path ? this.#rewriteRules : undefined;
      let fixedPoint: ItxExpression = ["itx", "builtins", ...withoutBuiltIns(entered)];
      let rules: readonly ItxExpressionRewriteRule[] = [];
      let hopConfigWorker: { cd?: string; getStep: [string, ...unknown[]] } | undefined;
      const enteredRoot = itxExpressionStepName(withoutBuiltIns(entered)[0]) || "";
      if (liveRules || !entersOwnRoot(entered) || roots().portable.has(enteredRoot)) {
        if (liveRules) rules = liveRules();
        else if (!isBuiltInsRooted(entered)) {
          const ended =
            readFirst && hops > 0 && at !== this.#path && !readFirst.has(at)
              ? this.#endedSnapshotOf(at)
              : undefined;
          if (ended && sentWhole(ended.rules, entered, at))
            return remembered({
              route: located(at, entered, {
                ...caller,
                path: origin,
                cause,
                ifTable: { at, version: ended.version },
              }),
              validUntil: Math.min(validUntil, Date.now() + ended.expiresAt - ended.readAt),
              rules: ended.rules,
            });
          crossed.push(at);
          const snapshot = await this.#reach.snapshotOf(at);
          validUntil = Math.min(validUntil, snapshot.expiresAt);
          readAt = Math.min(readAt, snapshot.readAt);
          rules = snapshot.rules;
        }
        try {
          fixedPoint = resolveItxExpression(
            () => rules,
            entered,
            implicitRootsAt(at),
            (rule) => {
              hopConfigWorker = workerGetStepOfConfigRule(rule) ?? undefined;
              configChosenGet = undefined;
            },
          ).at(-1)!;
        } catch (error) {
          if (errorCode(error) !== "NO_ITX_EXPRESSION_MATCH") throw error;
          if (hops === 0 && !liveRules) return remembered({ route: own(), validUntil, rules });
          if (hops > 0 && error instanceof Error)
            Object.assign(error, {
              validUntil,
              readAt,
              ...(isConfigPointerMatch(entered) && { unpublishedConfig: true }),
            });
          throw error;
        }
        const cdStep = fixedPoint[2];
        if (fixedPoint.length > 3 && Array.isArray(cdStep) && cdStep[0] === "cd") {
          if (typeof cdStep[1] !== "string")
            throw codedError("INVALID_INPUT", `cd takes a path, got ${JSON.stringify(cdStep[1])}`);
          configChosenGet = hopConfigWorker?.cd === cdStep[1] ? hopConfigWorker.getStep : undefined;
          at = resolveContextPath(origin, cdStep[1]);
          entered = ["itx", ...fixedPoint.slice(3)];
          // Only the refusal needs a label. Never format RPC arguments (including file bodies).
          cause = crossingOneMore(cause, "itx.cd");
          continue;
        }
      }
      if (hopConfigWorker && !hopConfigWorker.cd) configChosenGet = hopConfigWorker.getStep;
      const root = itxExpressionStepName(fixedPoint[2]) || "";
      const portable = roots().portable.has(root);
      const ownIdentity =
        IDENTITY_ROOTS.has(root) && at === this.#path && Object.hasOwn(this.#builtIns, root);
      const vouched = root === "workers" && runsThePublishedConfig(rules, fixedPoint);
      const byConfigRow =
        root === "workers" &&
        !vouched &&
        !!configChosenGet &&
        jsonEqual(fixedPoint[3], configChosenGet);
      const route =
        root === "workers" && (vouched || byConfigRow || !(liveRules && hops === 0))
          ? walked(
              {
                workers: this.#reach.workersOf(
                  at,
                  { ...caller, path: origin },
                  hops,
                  vouched,
                  byConfigRow,
                ),
              },
              fixedPoint,
              at,
            )
          : root === "run" && this.#reach.runOf
            ? walked(
                {
                  run: this.#reach.runOf(at, { ...caller, path: origin, cause }),
                },
                fixedPoint,
                at,
              )
            : liveRules ||
                (portable && Object.hasOwn(this.#builtIns, root)) ||
                root === "cd" ||
                ownIdentity
              ? walked(this.#builtIns, fixedPoint, at)
              : hops > 0 && !portable
                ? located(at, entered, { ...caller, path: origin, cause })
                : own();
      return remembered({ route, validUntil, rules });
    }
  }

  async #walk(
    builtIns: Record<string, unknown>,
    fixedPoint: ItxExpression,
    extraArgs: unknown[],
  ): Promise<unknown> {
    const rootName = itxExpressionStepName(fixedPoint[2]);
    const roots = () => Object.keys(builtIns).join(", ");
    if (!rootName)
      throw new Error(
        `"itx.builtins" names the reserved root — name a built-in under it (${roots()})`,
      );
    if (!Object.hasOwn(builtIns, rootName))
      throw codedError(
        "NO_ITX_EXPRESSION_MATCH",
        `no built-in ${JSON.stringify(rootName)} under itx.builtins (${roots()})`,
      );
    const rpcSessionsSteppedPast: unknown[] = [];
    try {
      const { value, receiver } = await walkSteps(
        { value: builtIns, receiver: undefined },
        fixedPoint.slice(2),
        rpcSessionsSteppedPast,
      );
      return extraArgs.length > 0
        ? await callOn(value, receiver, extraArgs)
        : await awaitAnswerReleasedIfRejected(value);
    } finally {
      releaseRpcSessions(rpcSessionsSteppedPast);
    }
  }
}

const ENDED_TABLE_HANDLE_MS = 1_000;

function sentWhole(
  rules: readonly ItxExpressionRewriteRule[],
  entered: ItxExpression,
  at: string,
): boolean {
  let fixedPoint: ItxExpression;
  try {
    fixedPoint = resolveItxExpression(() => rules, entered, implicitRootsAt(at)).at(-1)!;
  } catch {
    return false;
  }
  const root = itxExpressionStepName(fixedPoint[2]) || "";
  return root !== "cd" && root !== "workers" && root !== "run" && !roots().portable.has(root);
}
