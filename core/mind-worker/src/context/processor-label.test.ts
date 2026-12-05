// processor-label.test.ts — who may write an event's `source.processor`, in workerd
// (./fixtures/worker-asker.ts): the real context's class and a loader. The kernel keeps the label
// only on an append through a facet's own handle to its own context, and names the facet there
// (core/itx/src/caller.ts `stampCaller`): an app Worker, a member, or another facet that claims
// a processor's label lands without one, and a facet that names another is written as itself.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/rooms/a";
const ELSEWHERE = "/rooms/b";

const CODE = `
const said = (n, processor) => ({ type: "demo/said", payload: { n }, source: { processor } });
export default ({ getItx }) => ({
  async write(path, n, processor) {
    using itx = getItx();
    await itx.cd(path).append(said(n, processor));
  },
});
export const Robot = ({ getItx }) => ({
  async write(n, processor) {
    using itx = getItx();
    await itx.append(said(n, processor));
  },
  async writeThere(path, n, processor) {
    using itx = getItx();
    await itx.cd(path).append(said(n, processor));
  },
});
`;
const facet = (cacheKey: string) => ({ source: { "worker.js": CODE }, cacheKey, className: "Robot" });
const APP = { source: { "worker.js": CODE }, cacheKey: "app" };
const ROBOTS = { slug: "robot", version: "1", whileProcessing: { offset: 3, type: "demo/asked" } };

test(
  "only a facet's own append to its own context keeps source.processor, under the facet's name",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    const robot = member.cd(ROOM).facets.get("robot", facet("robot"));
    const mimic = member.cd(ROOM).facets.get("mimic", facet("mimic"));

    await robot.write(1, ROBOTS);
    // a facet that names another processor is written as itself
    await robot.write(2, { slug: "someone-else", version: "1" });
    // another facet of the context cannot write as the robot
    await mimic.write(3, ROBOTS);
    // an app Worker, and a member, cannot write as a processor
    await member.builtins.workers.get(APP).write(ROOM, 4, ROBOTS);
    await member.cd(ROOM).append({ type: "demo/said", payload: { n: 5 }, source: { processor: ROBOTS } });
    // nor can the robot in another context, where it is no processor
    await robot.writeThere(ELSEWHERE, 6, ROBOTS);

    expect(await labels(member, ROOM)).toEqual([
      { n: 1, processor: ROBOTS },
      { n: 2, processor: { slug: "robot", version: "1" } },
      { n: 3, processor: { ...ROBOTS, slug: "mimic" } },
      { n: 4 },
      { n: 5 },
    ]);
    expect(await labels(member, ELSEWHERE)).toEqual([{ n: 6 }]);
  },
);

async function labels(member: Member, path: string) {
  const { events } = await member.cd(path).readEvents(0, 1000);
  return events
    .filter(({ type }) => type === "demo/said")
    .map(({ payload, source }) => ({
      n: (payload as { n: number }).n,
      ...(source?.processor ? { processor: source.processor } : {}),
    }));
}

type Event = { type: string; payload?: unknown; source?: { processor?: unknown } };
type Writer = { write(...args: unknown[]): Promise<void> };
type Robot = Writer & { writeThere(...args: unknown[]): Promise<void> };
type Member = {
  cd(path: string): Member;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  append(event: unknown): Promise<unknown>;
  facets: { get(name: string, spec: unknown): Robot };
  builtins: { workers: { get(spec: unknown): Writer } };
};

function session<Itx>(runtime: Miniflare & { origin: string }, path: string) {
  const socket = new WebSocket(`${runtime.origin}${path}`);
  return { itx: newWebSocketRpcSession<never>(socket) as unknown as Itx };
}

/** One module of the file at `entry`, for workerd. */
async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  return result.outputFiles[0]!.text;
}

async function mind() {
  const [fixture, sdk] = await Promise.all([
    bundled("./fixtures/worker-asker.ts"),
    bundled("./fixtures/worker-asker-sdk.ts"),
  ]);
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: fixture } },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
            LOADER: { type: "worker-loader" },
            SDK: { type: "text", value: sdk },
            COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return Object.assign(runtime, { origin, [Symbol.asyncDispose]: () => runtime.dispose() });
}
