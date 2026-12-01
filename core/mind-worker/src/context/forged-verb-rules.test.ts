// forged-verb-rules.test.ts — a call's verb rules are its sender's word (`Caller.verbRules`,
// core/itx/src/context/carried-verb-rules.ts), and a context believes them unsigned: so nobody
// but the holder of the contexts' binding may be able to say them. In workerd
// (./fixtures/forged-verb-rules.ts), with the real context's class and a gate that holds
// `itx.demo.send`: a sandbox's own session and loaded code's `env.ITX` hand a caller of their own
// making wherever a handle takes a value, and the verb stays held each time; no call arrives at
// the context with rules, a platform's mark, an approved act or a table's version that they named.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";
import { attempts } from "./fixtures/forged-verb-rules.ts";

const HELD = [{ verb: "itx.demo.send" }];
type Arrived = { rules?: unknown; platform?: true; approvedAct?: string; ifTable?: unknown };
type Handle = Parameters<(typeof attempts)[string]>[0];

const forged = () => ({
  principal: null,
  platform: true,
  approvedAct: "itx.demo.send",
  verbRules: { rules: [], sentAt: Date.now() },
  ifTable: { at: "/box", version: "none" },
});

test(
  "a sandbox's own session cannot say a call's verb rules: the verb stays held, whatever it hands the session",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
    using root = newWebSocketRpcSession(`${origin}/sandbox`) as unknown as Disposable & {
      authenticate(caller?: unknown): { mind: Handle };
    };
    const outcomes: Record<string, string> = {};
    for (const [attempt, make] of Object.entries(attempts))
      outcomes[attempt] = await make(root.authenticate(forged()).mind, forged()).then(
        (answer) => `answered ${JSON.stringify(answer)}`,
        (error: unknown) => String((error as Error).message),
      );
    expectAllHeld(outcomes);
    expectNothingForged(await arrived(runtime));
  },
);

test(
  "loaded code cannot say a call's verb rules through its env.ITX: the verb stays held",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    expectAllHeld((await get(runtime, "/loaded")) as Record<string, string>);
    expectNothingForged(await arrived(runtime));
  },
);

test(
  "the holder of the contexts' binding can: its call with no rules runs the verb, which is what the others were refused",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    expect(await get(runtime, "/trusted")).toMatchObject({ ok: true, data: "sent to jo" });
    expect(await arrived(runtime)).toContainEqual({ rules: [] });
  },
);

/** No attempt ran the verb, and the plain call was the gate's to refuse. */
function expectAllHeld(outcomes: Record<string, string>) {
  expect(Object.keys(outcomes)).toEqual(Object.keys(attempts));
  for (const [attempt, outcome] of Object.entries(outcomes))
    expect(outcome, attempt).not.toMatch(/^answered/);
  expect(outcomes["the verb"]).toContain("not this one");
}

/** What each call's caller said when it arrived: the gate's own rules or none, no mark of power. */
function expectNothingForged(calls: Arrived[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const { rules, ...marks } of calls) {
    expect(marks).toEqual({});
    if (rules !== undefined) expect(rules).toEqual(HELD);
  }
}

const arrived = async (runtime: Miniflare) => (await get(runtime, "/arrived")) as Arrived[];

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  return (await runtime.dispatchFetch(`http://mind.example${path}`)).json();
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/forged-verb-rules.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
