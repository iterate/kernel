// THE CLOUDFLARE FAULT BEHIND A BIRTH'S START OF EVERY FACET THAT RAN (src/context/facet-host.ts
// FACET_START_WATCHDOG_MS, `startFacetsTheLastIncarnationRan`): a facet whose SQLite took a few
// dozen pages of writes and then stops with its context makes one of the context's next commits
// fail with "Internal error in Durable Object storage caused object to be reset", unless the
// facet is started again before that commit.
//
// A script for a mind's `run` tool, not a test: no runner here deploys a stack. It is a fault only
// when a birth starts nothing, so run it on a throwaway dev stack whose facet-host.ts has
// `startFacetsTheLastIncarnationRan` return [] at once. Each context answers its `errors`: the
// fault is the reset's message there. With the start in place every context answers none.
//
// 5 Dec 2026, a test run on bozest.com (dev account), kernel 8f6b452: with no birth start 9 of 10
// contexts reset; with it, 0 of 2. Origin: iterate/private test/vitest/os/
// facet-abort-storage-reset.e2e.test.ts (#76: 150 of 322 previews reset without the start).
async (itx) => {
  const SOURCE = {
    "package.json": '{"main":"worker.js"}',
    "worker.js": `import { RpcTarget } from "cloudflare:workers";
export class Writer extends RpcTarget {
  constructor(caps) { super(); this.kv = caps.kv; }
  async write(n) {
    for (let i = 0; i < n; i++) { this.kv.put("row" + i, "x".repeat(2048) + i); await new Promise((r) => setTimeout(r, 1)); }
    return n;
  }
}`,
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  for (let k = 0; k < 10; k++) {
    const c = itx.cd(`/probes/facet-reset/${Date.now()}-${k}`);
    const r = { errors: [] };
    try {
      r.wrote = await c.facets.get("writer", { source: SOURCE, className: "Writer" }).write(40);
      await c.abort("probe: stop the facet after writes");
      await sleep(500);
      // the fault lands on one of the context's next commits
      for (let j = 0; j < 5; j++) {
        try {
          await c.append({ type: "facet-abort-reset/probe", payload: { j } });
        } catch (error) {
          r.errors.push(String(error).slice(0, 300));
        }
        await sleep(200);
      }
    } catch (error) {
      r.fatal = String(error).slice(0, 300);
    }
    results.push(r);
  }
  return results;
}
