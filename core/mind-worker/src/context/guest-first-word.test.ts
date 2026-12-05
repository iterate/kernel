// guest-first-word.test.ts — a guest's first word to a context with no agent yet, in workerd
// (./fixtures/worker-asker.ts): the real context's class, a loader, and the guest's view on a
// capnweb socket (core/itx/src/person-context.ts, A FIRST WORD). The root's row `itx.agents` is a
// loaded app here, as the mind's agents app is a row there, and its `create` starts the agent: a
// facet `agent` whose `message` writes what it heard.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/rooms/a";

const CODE = `
const AGENT = { source: { "worker.js": "__SELF__" }, cacheKey: "agent", className: "Agent" };
export default ({ getItx }) => ({
  async create(path) {
    using itx = getItx();
    await itx.cd(path).facets.get("agent", AGENT).hello();
    return { path, created: true };
  },
});
export const Agent = ({ getItx }) => ({
  hello: () => "hi",
  async message(words, from, options) {
    using itx = getItx();
    return await itx.append({ type: "demo/heard", payload: { words, from, options: options ?? null } });
  },
});
`;
const SOURCE = CODE.replace('"__SELF__"', () => JSON.stringify(CODE));
const AGENTS = { source: { "worker.js": SOURCE }, cacheKey: "agents" };

test(
  "a guest's first word to a context with no agent starts the mind's agent there, and the agent hears it",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    const guest = session<View>(runtime, "/guest").itx;
    // the mind's agents app, as installAgents writes it: a row of the root at `itx.agents`
    await member.provide(["itx", "agents"], ["itx", "builtins", "workers", ["get", AGENTS]]);

    await guest.agents.get(ROOM).message("hello", { key: "page-1:1" });
    await guest.agents.get(ROOM).message("again");
    const heard = (await member.cd(ROOM).readEvents(0, 1000)).events.filter(
      ({ type }) => type === "demo/heard",
    );
    expect(heard.map(({ payload }) => payload)).toEqual([
      { words: "hello", from: "/", options: { key: "page-1:1" } },
      { words: "again", from: "/", options: null },
    ]);
    expect(heard[0]?.source?.onBehalfOf).toMatchObject({ principal: { kind: "guest" } });
  },
);

type Event = { type: string; payload?: unknown; source?: { onBehalfOf?: unknown } };
type Member = {
  cd(path: string): Member;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  provide(match: unknown, target: unknown): Promise<unknown>;
};
type View = {
  agents: { get(path: string): { message(words: string, options?: unknown): Promise<unknown> } };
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
