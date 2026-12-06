// lib.test.ts — the live-state delta format (the one invariant that matters: applyPatch(a, diff(a, b))
// always deep-equals b — every shape below proves it, then asserts the op shapes we promised: append
// fast path, wholesale array replace, key remove), the same-origin check as `{ origin, becomes }`
// rows, and which deployment a hostname is (the environment favicon).
import { expect, test, vi } from "vitest";
import {
  applyPatch,
  birthFailureOnPage,
  causeLeavingTheStack,
  cookieValueOf,
  deploymentEnvironment,
  diff,
  environmentFaviconHref,
  environmentFaviconSvg,
  environmentTitle,
  forwardIssues,
  ITERATE_CAUSE_HEADER,
  fetchLeavingTheStack,
  leavingTheStack,
  noSitePage,
  oneStepDeeper,
  type PatchOp,
  isSameOriginBrowserRequest,
  matchesIfNoneMatch,
  jsonEqual,
  type Issue,
  releaseRpcSessions,
  reportIssue,
} from "./lib.ts";

// ── our mark, as it leaves the stack ──
const roundtrip = (a: unknown, b: unknown) => {
  const ops = diff(a, b);
  expect(ops, `diff(${JSON.stringify(a)}, ${JSON.stringify(b)})`).toBeDefined();
  expect(applyPatch(a, ops!)).toEqual(b);
  return ops!;
};

test("deep-equal values diff to undefined (the don't-emit signal)", () => {
  expect(diff({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBeUndefined();
  expect(diff(3, 3)).toBeUndefined();
});

test("scalar and key changes are replace/add/remove ops", () => {
  expect(roundtrip({ count: 1 }, { count: 2 })).toEqual([
    { op: "replace", path: "/count", value: 2 },
  ]);
  expect(roundtrip({ a: 1 }, { a: 1, b: 2 })).toEqual([{ op: "add", path: "/b", value: 2 }]);
  expect(roundtrip({ a: 1, b: 2 }, { a: 1 })).toEqual([{ op: "remove", path: "/b" }]);
});

test("the chat-log fast path: pure array append becomes `add …/-` ops", () => {
  const ops = roundtrip({ messages: [{ t: "hi" }] }, { messages: [{ t: "hi" }, { t: "again" }] });
  expect(ops).toEqual([{ op: "add", path: "/messages/-", value: { t: "again" } }]);
});

test("tail truncation becomes remove ops; middle divergence replaces wholesale", () => {
  expect(roundtrip({ xs: [1, 2, 3] }, { xs: [1] })).toEqual([
    { op: "remove", path: "/xs/2" },
    { op: "remove", path: "/xs/1" },
  ]);
  expect(roundtrip({ xs: [1, 2, 3] }, { xs: [1, 9, 3] })).toEqual([
    { op: "replace", path: "/xs", value: [1, 9, 3] },
  ]);
});

test("nested recursion, type flips, and root replacement", () => {
  roundtrip({ a: { b: { c: 1 } } }, { a: { b: { c: 2, d: 3 } } });
  roundtrip({ a: [1] }, { a: { was: "array" } });
  expect(roundtrip(1, { now: "object" })).toEqual([
    { op: "replace", path: "", value: { now: "object" } },
  ]);
});

test("JSON-Pointer escaping for keys containing / and ~", () => {
  const ops = roundtrip({ "a/b": 1, "c~d": 2 }, { "a/b": 9, "c~d": 8 });
  expect(ops.map((o) => o.path).sort()).toEqual(["/a~1b", "/c~0d"]);
});

test("applyPatch never mutates its input", () => {
  const a = { messages: [{ t: "hi" }] };
  applyPatch(a, [{ op: "add", path: "/messages/-", value: { t: "x" } }]);
  expect(a.messages).toHaveLength(1);
});

test("keys shadowing Object.prototype members diff by OWN presence, not the chain", () => {
  expect(roundtrip({ toString: "hi" }, {})).toEqual([{ op: "remove", path: "/toString" }]);
  expect(roundtrip({}, { toString: "x" })).toEqual([{ op: "add", path: "/toString", value: "x" }]);
  roundtrip({ constructor: "a", keep: 1 }, { keep: 1 });
});

test("diff sees JSON semantics: undefined keys vanish, Dates diff as their ISO strings", () => {
  // a key "becoming undefined" is a REMOVAL on the wire, never a value-less op
  expect(diff({ a: 1, b: 2 }, { a: 1, b: undefined })).toEqual([{ op: "remove", path: "/b" }]);
  expect(diff({ a: undefined }, { a: undefined })).toBeUndefined();
  // a changed Date emits a real patch (structural equal() alone would call them identical)
  const ops = diff({ at: new Date(0) }, { at: new Date(1000) });
  expect(ops).toEqual([{ op: "replace", path: "/at", value: new Date(1000).toISOString() }]);
  // sparse-array holes normalize to null instead of producing holes in the ops array
  const sparse = [1];
  sparse[3] = 4;
  expect(applyPatch([1], diff([1], sparse)!)).toEqual([1, null, null, 4]);
});

test("diff costs by the change: a part that is the same object on both sides is never read", () => {
  let reads = 0;
  const counted = <T extends object>(v: T): T =>
    new Proxy(v, {
      get: (t, k, r) => (reads++, Reflect.get(t, k, r)),
      has: (t, k) => (reads++, Reflect.has(t, k)),
      ownKeys: (t) => (reads++, Reflect.ownKeys(t)),
      getOwnPropertyDescriptor: (t, k) => (reads++, Reflect.getOwnPropertyDescriptor(t, k)),
      getPrototypeOf: (t) => (reads++, Reflect.getPrototypeOf(t)),
    });
  const rows: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) rows[`/agents/${i}`] = counted({ title: "t".repeat(100), n: 0 });
  const log = counted([{ t: "hi" }]);
  const at = counted({ toJSON: () => "a date" }); // even a part that the wire would change
  const a = { rows, log, at, n: 1 };
  const b = { rows: { ...rows, "/agents/7": { title: "new", n: 1 } }, log, at, n: 2 };
  expect(diff(a, b)).toEqual([
    { op: "replace", path: "/rows/~1agents~17/title", value: "new" },
    { op: "replace", path: "/rows/~1agents~17/n", value: 1 },
    { op: "replace", path: "/n", value: 2 },
  ]);
  // the old row 7 alone was read, the 99 others and the two shared parts were not
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(20);
});

test("diff of values that are not plain JSON is the diff of what the wire carries of them", () => {
  const wire = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
  class Point {
    x: number;
    y?: number;
    constructor(x: number, y?: number) {
      this.x = x;
      this.y = y;
    }
  }
  const hole = [1, 2, 3];
  delete hole[1];
  const shared = { at: new Date(5), gone: undefined, f: () => 1 };
  const values: unknown[] = [
    { a: 1, b: undefined },
    { a: 1 },
    { a: 1, b: null },
    { a: 1, b: () => 1, c: Symbol("s") },
    { at: new Date(0), xs: [1] },
    { at: new Date(1000), xs: [1, undefined] },
    { at: new Date(1000), xs: [1, null] },
    { at: new Date(1000), xs: [1, () => 1, Number.NaN] },
    { xs: hole },
    { xs: [1, null, 3] },
    { xs: [1, undefined, 3, new Date(7)] },
    { n: Number.NaN },
    { n: null },
    { n: -0 },
    { n: 0 },
    { n: Number.POSITIVE_INFINITY, m: new Map([[1, 2]]) },
    { m: {} },
    { p: new Point(1) },
    { p: { x: 1 } },
    { p: new Point(1, 2) },
    { p: { toJSON: () => [1, { deep: undefined, kept: new Date(9) }] } },
    { p: [1, { kept: new Date(9).toISOString() }] },
    { p: { toJSON: () => undefined }, q: 1 },
    { q: 1 },
    { shared, n: 1 },
    { shared, n: 2, extra: [shared] },
    { shared: { ...shared }, n: 2 },
    [shared, undefined, shared],
    [shared, null, shared, undefined],
    new Date(11),
    Number.NaN,
    null,
    "text",
  ];
  for (const a of values)
    for (const b of values) {
      const ops = diff(a, b);
      const label = `diff(${JSON.stringify(a)}, ${JSON.stringify(b)})`;
      if (jsonEqual(wire(a), wire(b))) expect(ops, label).toBeUndefined();
      else {
        expect(ops, label).toBeDefined();
        expect(wire(ops), label).toEqual(ops); // each op as the wire carries it
        for (const op of ops!) expect(op.op === "remove" || "value" in op, label).toBe(true);
        expect(applyPatch(wire(a), ops!), label).toEqual(wire(b));
      }
    }
  // a key "__proto__" stays a key where a member beside it is not plain
  expect(
    diff(JSON.parse('{"__proto__": {"a": 1}, "u": 1}'), {
      ...(JSON.parse('{"__proto__": {"a": 2}}') as object),
      u: undefined,
      d: new Date(3),
    }),
  ).toEqual([
    { op: "remove", path: "/u" },
    { op: "replace", path: "/__proto__/a", value: 2 },
    { op: "add", path: "/d", value: new Date(3).toISOString() },
  ]);
  // what the wire cannot carry throws, wherever the change put it
  expect(() => diff({ a: 1 }, { a: 1, big: 1n })).toThrow(TypeError);
  expect(() => diff({ xs: [1] }, { xs: [1, { deep: [1n] }] })).toThrow(TypeError);
  expect(() => diff({ a: { b: 1 } }, { a: { b: 1n } })).toThrow(TypeError);
});

test("a key that the wire has nothing for, the same on both sides, is on neither side of the diff", () => {
  const a = { x: undefined, y: 1 };
  expect(diff(a, { ...a, z: undefined })).toBeUndefined();
  expect(diff(a, { ...a, at: new Date(0) })).toEqual([
    { op: "add", path: "/at", value: new Date(0).toISOString() },
  ]);
  expect(diff({ x: undefined, y: 1, z: undefined }, { x: undefined, y: 1 })).toBeUndefined();
  const f = () => 1;
  expect(diff({ f, y: 1 }, { f, y: 1, n: Number.NaN })).toEqual([
    { op: "add", path: "/n", value: null },
  ]);
});

// THE DIFF AS IT WAS (kernel c26c704): both whole values through the round trip, then walked.
// Kept here as what `diff` must answer, op for op.
function diffByRoundTrip(a: unknown, b: unknown): PatchOp[] | undefined {
  const json = (v: unknown) => {
    const s = JSON.stringify(v);
    return s ? (JSON.parse(s) as unknown) : undefined;
  };
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && !!v && !Array.isArray(v);
  const escape = (seg: string) => seg.replaceAll("~", "~0").replaceAll("/", "~1");
  const walk = (a: unknown, b: unknown, path: string): PatchOp[] | undefined => {
    if (jsonEqual(a, b)) return undefined;
    if (Array.isArray(a) && Array.isArray(b)) {
      const shared = Math.min(a.length, b.length);
      let p = 0;
      while (p < shared && jsonEqual(a[p], b[p])) p++;
      if (p === a.length)
        return b.slice(p).map((value) => ({ op: "add", path: `${path}/-`, value }));
      if (p === b.length)
        return a
          .slice(p)
          .map((_, i) => ({ op: "remove", path: `${path}/${a.length - 1 - i}` }) as const);
      return [{ op: "replace", path, value: b }];
    }
    if (isRecord(a) && isRecord(b)) {
      const ops: PatchOp[] = [];
      for (const k of Object.keys(a))
        if (!Object.hasOwn(b, k)) ops.push({ op: "remove", path: `${path}/${escape(k)}` });
      for (const k of Object.keys(b)) {
        if (!Object.hasOwn(a, k))
          ops.push({ op: "add", path: `${path}/${escape(k)}`, value: b[k] });
        else ops.push(...(walk(a[k], b[k], `${path}/${escape(k)}`) ?? []));
      }
      return ops.length ? ops : undefined;
    }
    return [{ op: "replace", path, value: b }];
  };
  return walk(json(a), json(b), "");
}

test("diff answers the ops of the round-trip diff for seeded pairs, each a changed copy that shares parts with the other", () => {
  let seed = 20261204;
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
  };
  class Point {
    x = 1;
    gone = undefined;
  }
  const f = () => 1;
  const sym = Symbol("s");
  const leaf = (): unknown =>
    [
      undefined,
      undefined,
      null,
      rnd(3),
      `s${rnd(3)}`,
      rnd(2) === 0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      f,
      sym,
      new Date(rnd(3)),
      new Point(),
      new Map([[1, 2]]),
      { toJSON: () => undefined },
      { toJSON: () => [1, undefined, { at: new Date(2), gone: undefined }] },
    ][rnd(16)];
  const make = (depth: number): unknown => {
    const kind = depth > 3 ? 0 : rnd(5);
    if (kind < 2) return leaf();
    const n = rnd(5);
    if (kind === 2) {
      const xs: unknown[] = [];
      for (let i = 0; i < n; i++) xs.push(make(depth + 1));
      if (rnd(5) === 0) xs.length += 1; // a hole
      return xs;
    }
    const o: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) o[`k${rnd(6)}`] = make(depth + 1);
    return o;
  };
  // a copy with some members changed: the others are the same objects as in `v`
  const change = (v: unknown, depth: number): unknown => {
    if (rnd(8) === 0) return make(depth);
    if (Array.isArray(v)) {
      const xs = v.slice(0, rnd(4) === 0 ? rnd(v.length + 1) : v.length);
      for (let i = 0; i < xs.length; i++) if (rnd(4) === 0) xs[i] = change(xs[i], depth + 1);
      for (let n = rnd(4) === 0 ? rnd(3) : 0; n > 0; n--) xs.push(make(depth + 1));
      return xs;
    }
    if (typeof v === "object" && v && Object.getPrototypeOf(v) === Object.prototype) {
      const o: Record<string, unknown> = { ...v };
      for (const k of Object.keys(o)) {
        if (rnd(4) === 0) o[k] = change(o[k], depth + 1);
        else if (rnd(8) === 0) delete o[k];
      }
      if (rnd(3) === 0) o[`k${rnd(8)}`] = make(depth + 1);
      return o;
    }
    return rnd(3) === 0 ? make(depth) : v;
  };
  let changed = 0;
  for (let i = 0; i < 5000; i++) {
    const a = make(0);
    const b = change(a, 0);
    const want = diffByRoundTrip(a, b);
    const got = diff(a, b);
    if (want) changed++;
    // by its JSON too: `toEqual` takes an op with no value for one whose value is undefined
    expect([got, JSON.stringify(got)], `pair ${i}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`).toEqual(
      [want, JSON.stringify(want)],
    );
  }
  expect(changed).toBeGreaterThan(1000); // the pairs do differ
});

test("applyPatch cannot touch prototypes (patches arrive over the wire)", () => {
  expect(() => applyPatch({}, [{ op: "add", path: "/__proto__/polluted", value: true }])).toThrow(
    /__proto__/,
  );
  // traversal is own-property-only: an inherited member never resolves as a container
  expect(() =>
    applyPatch({}, [{ op: "add", path: "/constructor/prototype/polluted", value: true }]),
  ).toThrow(/missing path/);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

// ── origin ── the check a cookie-carrying request rides on (app-server.ts,
// core/boundary-worker/src/host-session.ts): `{ origin, becomes }` rows for a request to
// https://worker.example/api.

const originRows: { headers: Record<string, string>; becomes: boolean }[] = [
  { headers: {}, becomes: true }, // no Origin at all: a non-browser client
  { headers: { origin: "" }, becomes: false }, // a PRESENT but empty Origin is foreign — never "no Origin" (lib.ts's one null-vs-empty exception)
  { headers: { origin: "https://worker.example" }, becomes: true }, // the page is this origin
  { headers: { origin: "https://evil.example" }, becomes: false }, // another site drove the browser
  { headers: { origin: "https://site--prj.worker.example" }, becomes: false }, // same site is not same origin: a mind host
  { headers: { origin: "http://worker.example" }, becomes: false }, // the scheme is part of the origin
  { headers: { origin: "https://worker.example:8443" }, becomes: false }, // so is the port
  { headers: { origin: "null" }, becomes: false }, // an opaque origin (a sandboxed document) is foreign
  { headers: { origin: "not a url" }, becomes: false },
];
for (const { headers: sent, becomes } of originRows)
  test(`Origin ${JSON.stringify(sent)} ⇒ ${becomes}`, () => {
    const headers = new Headers(sent);
    expect(isSameOriginBrowserRequest({ url: "https://worker.example/api", headers })).toBe(
      becomes,
    );
  });

// ── If-None-Match ── RFC 9110 13.1.2: the weak comparison over a list, and "*".
const ifNoneMatchRows: { header: string | null; etag: string; becomes: boolean }[] = [
  { header: null, etag: '"v1"', becomes: false },
  { header: '"v1"', etag: '"v1"', becomes: true },
  { header: 'W/"v1"', etag: '"v1"', becomes: true }, // what a browser holds after Cloudflare compressed the answer
  { header: '"v1"', etag: 'W/"v1"', becomes: true },
  { header: '"v0", W/"v1"', etag: '"v1"', becomes: true },
  { header: '"v0","v2"', etag: '"v1"', becomes: false },
  { header: "*", etag: '"v1"', becomes: true },
  { header: '"v1"', etag: '"v10"', becomes: false },
  { header: '"a,b"', etag: '"a,b"', becomes: true }, // a comma inside the quotes is part of the tag
  { header: "v1", etag: '"v1"', becomes: false }, // no quotes: no entity tag
];
for (const { header, etag, becomes } of ifNoneMatchRows)
  test(`If-None-Match ${JSON.stringify(header)} against ${etag} ⇒ ${becomes}`, () => {
    expect(matchesIfNoneMatch(header, etag)).toBe(becomes);
  });

// ── cookies ── `cookieValueOf(header, name)`: `{ header, name, becomes }` rows.
const cookieRows: { header: string | null; name: string; becomes: string | null }[] = [
  { header: null, name: "a", becomes: null },
  { header: "a=1", name: "a", becomes: "1" },
  { header: "b=2; a=x=y", name: "a", becomes: "x=y" }, // a value may hold `=`
  { header: "a=", name: "a", becomes: "" },
  { header: "ab=1", name: "a", becomes: null }, // the whole name
  { header: "a", name: "a", becomes: null }, // no `=`: not a cookie
];
for (const { header, name, becomes } of cookieRows)
  test(`cookieValueOf(${JSON.stringify(header)}, ${JSON.stringify(name)}) ⇒ ${JSON.stringify(becomes)}`, () => {
    expect(cookieValueOf(header, name)).toBe(becomes);
  });

