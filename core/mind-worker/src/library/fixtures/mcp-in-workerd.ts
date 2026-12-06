// mcp-in-workerd.ts — a context that connects to an MCP server, run in workerd by
// ../mcp-in-workerd.test.ts. One Worker: the kernel (core-itx), the connection of ../mcp.ts as the
// root `connectToMcp`, a loader that runs a script's module as the mind's loader does, and a fake
// MCP server as the egress. `POST /run` runs its body as a script on the root context.
import { env } from "cloudflare:workers";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { contextAt, defineItxHost, sha256Hex } from "core-itx";
import { z } from "zod";
import { connectToMcp } from "../mcp.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  LOADER: WorkerLoader;
  /** iterate/sdk's `loaded-worker.ts`, bundled by the test: what gives a script its `getItx()`. */
  LOADED_WORKER: string;
  COMPATIBILITY_DATE: string;
};

/** What the fake server was asked, by method. Every request comes from the root context's own
 *  object, so one isolate holds it. */
const asked: { method: string; params: unknown }[] = [];

const AnyResult = z.looseObject({});
const AnyParams = z.looseObject({});

/** The task that the fake server makes of a call of `make_report`. */
const TASK = {
  taskId: "task-1",
  createdAt: "2026-11-26T12:00:00Z",
  lastUpdatedAt: "2026-11-26T12:00:00Z",
  ttlMs: null,
  pollIntervalMs: 1000,
};

/** A server of MCP Events (SEP-3415) with one event, which grants an hour, and of MCP tasks
 *  (SEP-2663) with one tool, `make_report`, which it runs as a task. The tool `asked` answers
 *  every events request and every tasks request it got. */
const sdkServer = createMcpHandler(() => {
  const server = new McpServer(
    { name: "fake-petshop", version: "1" },
    { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } },
  );
  server.registerTool("asked", {}, () => ({ content: [], structuredContent: { asked } }));
  server.registerTool(
    "make_report",
    {},
    // the cast: the SDK's type of a tool's answer knows no task, and hands this one on
    () => ({ resultType: "task", ...TASK, status: "working" }) as never,
  );
  server.server.setRequestHandler(
    "events/subscribe",
    { params: AnyParams, result: AnyResult },
    ({ _meta, ...params }) => {
      asked.push({ method: "events/subscribe", params });
      return {
        id: "sub_1",
        refreshBefore: new Date(Date.now() + 60 * 60_000).toISOString(),
        cursor: String(asked.length),
        truncated: false,
      };
    },
  );
  return server;
});

/** The SDK's server (2.1.0) answers "Method not found" to the tasks extension's own methods, so
 *  `tasks/get` is answered before it, as the dummy pet shop does: the task has completed. */
async function fakeServer(request: Request) {
  if (request.headers.get("mcp-method") !== "tasks/get") return sdkServer.fetch(request);
  const { id, params } = z
    .object({
      id: z.union([z.string(), z.number()]),
      params: z.looseObject({ taskId: z.string() }),
    })
    .parse(await request.json());
  asked.push({ method: "tasks/get", params: { taskId: params.taskId } });
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      ...TASK,
      status: "completed",
      result: { content: [{ type: "text", text: "3 pets" }] },
    },
  });
}

defineItxHost({
  firstPartyFacets: {},
  egress: fakeServer,
  loader: {
    // Only what `itx.run` hands over: a script's module, `worker.js` (core-itx
    // `runScriptModule`).
    prepareConfinedWorker: async ({ source }) => {
      const { "worker.js": worker } = z.object({ "worker.js": z.string() }).parse(source);
      const loaderId = JSON.stringify([await sha256Hex(worker)]);
      // the cast: the bindings of this fixture's Worker, which the test's Miniflare config gives
      const { LOADER, LOADED_WORKER, COMPATIBILITY_DATE } = env as unknown as Env;
      return {
        loaderId,
        load: () =>
          LOADER.get(loaderId, () => ({
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "main.js",
            modules: {
              "main.js":
                'import { hosts } from "./loaded-worker.js";\nimport * as code from "./worker.js";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n',
              "loaded-worker.js": LOADED_WORKER,
              "worker.js": worker,
            },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
  roots: {
    connectToMcp: {
      description: "the connection of ../mcp.ts, as the mind Worker's library gives it",
      build: ({ itx, connections }) =>
        connections &&
        ((url: string, options: { headers?: Record<string, string> } = {}) =>
          connections.memoized(["mcp", url, options], "nothing", () =>
            connectToMcp(itx, url, options, async () => ({
              url: "https://iterate.mind.test/api/mcp-webhook?path=%2F",
              secret: "whsec_fake",
            })),
          )),
    },
  },
});

export default {
  async fetch(request: Request) {
    if (new URL(request.url).pathname !== "/run")
      return new Response("Not found\n", { status: 404 });
    // as a member's script, which is how the mind's MCP tool `run` calls it (../../mcp.ts)
    return contextAt("/")
      .invoke(["itx", ["run", await request.text()]], [], {
        principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
      })
      .then(
        (result) => Response.json({ result }),
        (error: unknown) => Response.json({ error: String(error) }),
      );
  },
} satisfies ExportedHandler;
