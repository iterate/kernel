import { expect, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

// Each new stub enters the same Durable Object while earlier requests are open.
// Only the server is delayed. The client uses real workerd RPC promises.
async function stalledReads(count: number, duration: number, settle = 0) {
  const worker = `
import { DurableObject } from "cloudflare:workers";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
export class Owner extends DurableObject {
  calls = 0;
  async rulesSnapshot() {
    const slow = ++this.calls <= ${count};
    if (slow) await new Promise(resolve => setTimeout(resolve, ${duration}));
    return { version: slow ? "late" : "current", rules: [],
      routing: { fetchRoutes: {}, ingressTarget: null } };
  }
  count() { return this.calls; }
}
export default {
  async fetch(req, env, ctx) {
    const stub = () => env.OWNER.getByName("/");
    const writes = [];
    const read = () => ruleSnapshots.get("/", ctx, v => stub().rulesSnapshot(v),
      reading => ctx.waitUntil(reading), (name, row, outcome) => writes.push([name, row.slice(0, 5), outcome]));
    const one = () => read().then(snapshot => snapshot.version, error => error.code);
    const at = Date.now();
    const versions = await Promise.all([one(), one()]);
    const elapsed = Date.now() - at;
    if (${settle}) await new Promise(resolve => setTimeout(resolve, ${settle}));
    const cached = ruleSnapshots.held("/")?.version ?? null;
    versions.push(await one());
    return Response.json({ elapsed, writes, versions, cached, calls: await stub().count() });
  }
};`;
  return runWorker(worker);
}

async function runWorker(worker: string, relay = false) {
  const contents = (
    await build({
      stdin: { resolveDir: new URL("../../", import.meta.url).pathname, contents: worker },
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    })
  ).outputFiles[0]!.text;
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents } },
          },
          env: {
            OWNER: { type: "durable-object", worker: "mind", exportName: "Owner" },
            ...(relay && { CONTEXTS: { type: "durable-object", worker: "mind", exportName: "Owner" } }),
          },
          exports: {
            Owner: { type: "durable-object", storage: "sqlite" },
            ...(relay && { RootSnapshotRelay: { type: "worker" } }),
          },
        },
      },
    ],
  });
  try {
    await runtime.ready;
    const response = await runtime.dispatchFetch("http://mind.example/");
    expect(response.status).toBe(200);
    return (await response.json()) as { elapsed: number };
  } finally {
    await runtime.dispose();
  }
}

test.each(["renewal", "foreground"])(
  "a facet input lock does not wait for a %s whose reply it blocks",
  async (kind) => {
    const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
const table = version => ({ version, rules: [], routing: { fetchRoutes: {}, ingressTarget: null } });
export class Owner extends DurableObject {
  calls = 0;
  pending = Promise.withResolvers();
  async rulesSnapshot() {
    if (++this.calls > 1) return table("current");
    await this.pending.promise;
    return table("old");
  }
  release() { this.pending.resolve(); }
  count() { return this.calls; }

  async run() {
    const stub = () => this.env.OWNER.getByName("/");
    const writes = [], behind = [];
    const one = () => ruleSnapshots.get("/", this.ctx, v => stub().rulesSnapshot(v),
      p => behind.push(p), (name, row, outcome) => writes.push([name, row.slice(0, 5), outcome]))
      .then(s => s.version, e => e.code);
    if (${kind === "renewal"}) ruleSnapshots.put("/", table("seed"), Date.now() - 4950);
    const earlier = one();
    await new Promise(resolve => setTimeout(resolve, 100));
    const at = Date.now();
    const versions = await ruleSnapshots.withInputLock(this.ctx, (...args) => writes.push(args), async () => {
      // The owner replies immediately. Only the input lock delays delivery.
      await stub().release();
      return Promise.all([one(), one()]);
    });
    const elapsed = Date.now() - at;
    const outer = await earlier;
    await Promise.all(behind);
    return { elapsed, outer, versions, cached: ruleSnapshots.held("/")?.version,
      calls: await stub().count(), writes };
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.OWNER.getByName("caller").run());
  }
};`);
    expect(result).toMatchObject({
      calls: 2,
      outer: kind === "renewal" ? "seed" : "old",
      versions: ["current", "current"],
      cached: "current",
      writes: [
        ["rule_snapshot.lock_detached", [1, 1, Number(kind === "foreground")]],
        ["rule_snapshot.root_ms", [expect.any(Number), 1, -1, 1, expect.any(Number)], "single"],
        ["rule_snapshot.root_ms", [
          expect.any(Number), 1, -1, Number(kind === "foreground"),
          kind === "renewal" ? -1 : expect.any(Number),
        ], "single"],
      ],
    });
    expect(result.elapsed).toBeLessThan(1_000);
  },
  15_000,
);

test("workerd negotiates packed root replies without changing a non-root or legacy call", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { defineItxHost } from "../itx/src/host.ts";
import { RootTableEncoding, ROOT_TABLE_FORMAT } from "../itx/src/context/root-table.ts";
const writes = [];
defineItxHost({metrics: {writeDataPoint({blobs, doubles}) {
  writes.push([blobs[2], doubles[11], ...doubles.slice(13)]);
}}});
export class Owner extends DurableObject {
  transport = new RootTableEncoding();
  rulesSnapshot(version, accept) {
    if (version === 'one') return {version};
    const answer = { version:'one', ttlMs:5000,
      rules:Array.from({length:80}, (_, i) => ({
        match:['itx','item'+i], target:['itx','elsewhere'], description:'x'.repeat(260),
      })), routing:{fetchRoutes:{},ingressTarget:null} };
    return accept === ROOT_TABLE_FORMAT ? this.transport.encode(answer) : answer;
  }
}
export default {
  async fetch(req, env, ctx) {
    const reach = contextReach({namespace: env.OWNER, ctx, rootReader:'http'});
    const stub = env.OWNER.getByName('/');
    const original = await stub.rulesSnapshot();
    const full = await reach.snapshotOf('/');
    const again = await stub.rulesSnapshot(full.version, ROOT_TABLE_FORMAT);
    const other = await reach.snapshotOf('/other');
    return Response.json({
      identical: JSON.stringify(original.rules) === JSON.stringify(full.rules),
      ttl:full.expiresAt-full.readAt, length:full.rules.length,
      same:!again.rules && !again.packed, other:other.rules.length, writes,
    });
  }
};`);
  expect(result).toMatchObject({
    identical: true, ttl: 5000, length: 80, same: true, other: 80,
    writes: [["single", 2, 3, expect.any(Number), expect.any(Number), 0, -1, 1, 1]],
  });
});

test("a Durable Object records its write observation on the same root point", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { defineItxHost } from "../itx/src/host.ts";
const writes = [];
defineItxHost({metrics: {writeDataPoint({blobs, doubles}) {
  writes.push([blobs[0], doubles.length, doubles[11], doubles[17] >= 0, doubles[18], doubles[19]]);
}}});
export class Owner extends DurableObject {
  async rulesSnapshot() {
    await new Promise(r => setTimeout(r, 40));
    return {version: 'current', rules: [], routing: {fetchRoutes: {}, ingressTarget: null}};
  }
  async test() {
    const reach = contextReach({ namespace: this.env.OWNER, ctx: this.ctx });
    this.ctx.storage.kv.put('waking', 1);
    const ready = await Promise.all([reach.snapshotOf('/'), reach.snapshotOf('/')]);
    return { versions: ready.map(x => x.version), writes };
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.OWNER.getByName('caller').test());
  }
};`);
  expect(result).toEqual({
    versions: ["current", "current"],
    writes: [["rule_snapshot.root_ms", 20, 1, true, 1, 2]],
  });
});

test("a predicted crossing cannot spend the foreground deadline before demand", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { defineItxHost } from "../itx/src/host.ts";
const writes = [];
defineItxHost({metrics: {writeDataPoint({blobs, doubles}) {
  writes.push([blobs[2], doubles[1], doubles[3], doubles[4], doubles[5], doubles[11]]);
}}});
export class Owner extends DurableObject {
  calls = 0;
  restored = false;
  pending = Promise.withResolvers();
  async rulesSnapshot() {
    this.calls++;
    const blocked = !this.restored;
    if (blocked) await this.pending.promise;
    return {version: blocked ? "old" : "current", rules: [],
      routing: {fetchRoutes: {}, ingressTarget: null}};
  }
  restore() { this.restored = true; return this.calls; }
  release() { this.pending.resolve(); return this.calls; }
}
export default {
  async fetch(req, env, ctx) {
    const reach = contextReach({namespace: env.OWNER, ctx});
    const stub = env.OWNER.getByName("/");
    reach.snapshotAhead("/");
    reach.snapshotAhead("/");
    await new Promise(resolve => setTimeout(resolve, 2500));
    const before = await stub.restore();
    const at = Date.now();
    const versions = await Promise.all([reach.snapshotOf("/"), reach.snapshotOf("/")]);
    const elapsed = Date.now() - at;
    const calls = await stub.release();
    versions.push(await reach.snapshotOf("/"));
    return Response.json({before, calls, elapsed, versions: versions.map(v => v.version), writes});
  }
};`);
  expect(result).toMatchObject({
    before: 2, calls: 3, versions: ["current", "current", "current"],
    writes: [
      ["renewal-timeout", 2, 1, expect.any(Number), 4, 5],
      ["reread", 1, 1, expect.any(Number), 5, 5],
    ],
  });
  expect(result.elapsed).toBeLessThan(1_000);
}, 15_000);

test("a stalled root RPC does not hold up its readers or overwrite its replacement", async () => {
  const result = await stalledReads(1, 1_600, 1_700);
  expect(result).toMatchObject({
    calls: 2,
    cached: "current",
    versions: ["current", "current", "current"],
    writes: [["rule_snapshot.root_ms", [expect.any(Number), 2, expect.any(Number), 1, expect.any(Number)], "hedge"]],
  });
  expect(result.elapsed).toBeLessThan(1_500);
}, 15_000);

test("two stalled root RPCs recover inside the caller's budget", async () => {
  const result = await stalledReads(2, 8_000);
  expect(result).toMatchObject({
    calls: 3,
    cached: "current",
    versions: ["current", "current", "current"],
    writes: [["rule_snapshot.root_ms", [expect.any(Number), 3, expect.any(Number), 1, expect.any(Number)], "rescue"]],
  });
  expect(result.elapsed).toBeLessThan(3_000);
}, 15_000);

test("a stuck owner consumes one budget, leaves no table and can recover on the next lookup", async () => {
  const result = await stalledReads(3, 8_000);
  expect(result).toMatchObject({
    calls: 4,
    cached: null,
    versions: ["UNAVAILABLE", "UNAVAILABLE", "current"],
    writes: [
      ["rule_snapshot.root_ms", [expect.any(Number), 3, expect.any(Number), 1, expect.any(Number)], "deadline"],
      ["rule_snapshot.root_ms", [expect.any(Number), 1, -1, 1, expect.any(Number)], "single"],
    ],
  });
  // Allow for scheduling of the timer, but catch a wait for the five-second lease.
  expect(result.elapsed).toBeGreaterThanOrEqual(2_990);
  expect(result.elapsed).toBeLessThan(4_000);
}, 15_000);

test("only the second call observes owner writes and carries the caller clock", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { observeRootWrites } from "../itx/src/context/root-table.ts";
import { defineItxHost } from "../itx/src/host.ts";
const reads = [];
defineItxHost({metrics:{writeDataPoint({blobs,doubles}) {
  reads.push({outcome:blobs[2],start:doubles[6],tries:doubles[1],handler:doubles[7]});
}}});
export class Owner extends DurableObject {
  calls = [];
  rows = [];
  async rulesSnapshot(version, accept, probeAt) {
    const handlerAtMs = Date.now();
    this.calls.push([accept ?? null, probeAt ?? null]);
    if (this.calls.length===1) await new Promise(resolve=>setTimeout(resolve, 1800));
    if (probeAt!==undefined) {
      this.ctx.storage.kv.put('waking', 1);
      observeRootWrites(this.ctx.storage,(name,[ms,start,handler])=>{
        this.rows.push({name,observed:ms>=0,start,handler});
      },probeAt,handlerAtMs,"full");
    }
    return {version: "live", handlerAtMs, rules: [], routing: {fetchRoutes:{},ingressTarget:null}};
  }
  facts() { return {calls:this.calls,rows:this.rows}; }
}
export default {
  async fetch(req,env,ctx) {
    const reach=contextReach({namespace:env.OWNER,ctx,rootReader:"http"});
    const pair = await Promise.all([reach.snapshotOf('/'),reach.snapshotOf('/')]);
    const {rows,calls} = await env.OWNER.getByName('/').facts();
    return Response.json({versions:pair.map(t=>t.version),count:reads.length,
      attempts:reads[0].tries,outcome:reads[0].outcome,shapes:calls.map(c=>c[0]),
      initial:calls[0][1],matched:calls[1][1]===reads[0].start && rows[0]?.start===reads[0].start &&
        rows[0]?.handler===reads[0].handler,rows});
  }
};`);
  expect(result).toMatchObject({
    versions: ["live", "live"],
    count: 1,
    attempts: 2,
    outcome: "hedge",
    shapes: ["gzip-v1", null],
    initial: null,
    matched: true,
    rows: [{ name: "rule_snapshot.owner_sync_ms", observed: true }],
  });
});

test("the host relay uses the real root once and preserves the caller's clock and version", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
import { defineItxHost } from "../itx/src/host.ts";
export { RootSnapshotRelay } from "core-itx";
const points = {};
defineItxHost({metrics:{writeDataPoint({blobs,doubles}) {
  (points[blobs[0]] ??= []).push([blobs[2], ...doubles]);
}}});
export class Owner extends DurableObject {
  calls = [];
  rulesSnapshot(version, format, start) {
    this.calls.push([version, format, start]);
    return { version, ttlMs: 1000, handlerAtMs: Date.now() };
  }
  facts() { return this.calls; }
}
export default {
  async fetch(req, env, ctx) {
    const denied = await ctx.exports.RootSnapshotRelay.read("held", 1).then(() => false, () => true);
    ruleSnapshots.put("/", {version: "held", rules: [], routing: {fetchRoutes:{},ingressTarget:null}},
      Date.now() - 5000);
    // The first session cannot deliver. A second direct call would also stall.
    let direct = 0;
    const namespace = { getByName() { return { rulesSnapshot() {
      direct++;
      return new Promise(() => {});
    } }; } };
    const reach = contextReach({namespace, ctx, rootReader:"http"});
    const pair = await Promise.all([reach.snapshotOf("/"), reach.snapshotOf("/")]);
    const calls = await env.OWNER.getByName("/").facts();
    const [[outcome,,attempts,,,,,start,handler]] = points["rule_snapshot.root_ms"];
    const rows = points["rule_snapshot.relay_ms"];
    return Response.json({denied, direct, attempts, outcome, calls, one: pair[0] === pair[1],
      current: pair[0].expiresAt === start + 1000 && pair[0].version === "held",
      matched: calls[0]?.[2] === start && rows[0][2] === start && rows[0][6] === handler, rows});
  }
};`, true);
  expect(result).toEqual({
    denied: true, direct: 1, attempts: 2, outcome: "hedge",
    calls: [["held", null, expect.any(Number)]], one: true, current: true, matched: true,
    rows: [["unchanged", expect.any(Number), expect.any(Number), expect.any(Number), 0, 1, expect.any(Number)]],
  });
});

test("a Durable Object inside an input lock uses the host relay on a slow foreground hedge and keeps write sync telemetry", async () => {
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { contextReach } from "../itx/src/context/stateless-context.ts";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
import { defineItxHost } from "../itx/src/host.ts";
export { RootSnapshotRelay } from "core-itx";
const points = {};
defineItxHost({metrics:{writeDataPoint({blobs,doubles}) {
  (points[blobs[0]] ??= []).push([blobs[2], ...doubles]);
}}});
export class Owner extends DurableObject {
  calls = [];
  rulesSnapshot(version, format, start) {
    this.calls.push([version, format, start]);
    return { version, ttlMs: 1000, handlerAtMs: Date.now() };
  }
  facts() { return this.calls; }

  async testLockedRelay() {
    ruleSnapshots.put("/", {version: "held", rules: [], routing: {fetchRoutes:{},ingressTarget:null}},
      Date.now() - 5000);
    let direct = 0;
    const namespace = { getByName() { return { rulesSnapshot() {
      direct++;
      return new Promise(() => {});
    } }; } };
    return this.ctx.blockConcurrencyWhile(async () => {
      const reach = contextReach({ namespace, ctx: this.ctx });
      this.ctx.storage.kv.put("waking", 1);
      const pair = await Promise.all([reach.snapshotOf("/"), reach.snapshotOf("/")]);
      const calls = await this.env.OWNER.getByName("/").facts();
      const [[outcome,,attempts,,,,,start,handler,,,,reader,,,,,,writeMs]] = points["rule_snapshot.root_ms"];
      const rows = points["rule_snapshot.relay_ms"];
      return {
        direct, attempts, outcome, reader, writeObserved: writeMs >= 0, calls,
        one: pair[0] === pair[1],
        current: pair[0].expiresAt === start + 1000 && pair[0].version === "held",
        matched: calls[0]?.[2] === start && rows[0][2] === start && rows[0][6] === handler,
      };
    });
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.OWNER.getByName("caller").testLockedRelay());
  }
};`, true);
  expect(result).toEqual({
    direct: 1, attempts: 2, outcome: "hedge", reader: 1, writeObserved: true,
    calls: [["held", null, expect.any(Number)]], one: true, current: true, matched: true,
  });
});

test("one overloaded reread settles all 48 prediction waiters without a retry storm", async () => {
  // Fake timers can wake every waiter before processing the first reply.
  // Workerd can deliver a fast refusal between two timers due at the same time.
  const result = await runWorker(`
import { DurableObject } from "cloudflare:workers";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
export class Owner extends DurableObject {
  calls = 0;
  pending = Promise.withResolvers();
  async rulesSnapshot() {
    const n = ++this.calls;
    if (n <= 2) await this.pending.promise;
    if (n === 3) throw new Error("object is overloaded");
    return {version: n <= 2 ? "late" : "current", rules: [],
      routing: {fetchRoutes: {}, ingressTarget: null}};
  }
  release() { this.pending.resolve(); return this.calls; }
  count() { return this.calls; }
}
export default {
  async fetch(req, env, ctx) {
    const stub = () => env.OWNER.getByName("/");
    const send = () => stub().rulesSnapshot();
    const keep = p => ctx.waitUntil(p);
    const points = [];
    const metric = (_, row, outcome, ms, sent, readers) => points.push([outcome, row[1], sent, readers]);
    const read = () => ruleSnapshots.get("/", ctx, send, keep, metric)
      .then(s => s.version, e => e.code);
    ruleSnapshots.prefetchRoot(ctx, send, keep, metric);
    await new Promise(resolve => setTimeout(resolve, 2500));
    const at = Date.now();
    const answers = await Promise.all(Array.from({length: 48}, read));
    const elapsed = Date.now() - at;
    const calls = await stub().release();
    const next = await read();
    const hit = await read();
    return Response.json({answers, calls, elapsed, next, hit, total: await stub().count(), points});
  }
};`);
  expect(result).toMatchObject({
    answers: Array(48).fill("UNAVAILABLE"),
    calls: 3,
    next: "current",
    hit: "current",
    total: 4,
    points: [["renewal-timeout", 2, 2, 48], ["error", 1, 3, 48], ["single", 1, 1, 1]],
  });
  expect(result.elapsed).toBeLessThan(1_500);
}, 15_000);
