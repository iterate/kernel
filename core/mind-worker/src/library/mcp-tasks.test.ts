// A tool call that another MCP server runs as a task (MCP tasks, SEP-2663), as the connection of
// `itx.connectToMcp` handles it (./mcp.ts `callTool`, `getTask`, `cancelTask`, `followTask`),
// against a fake server and a context that records its schedules and its events. That the
// schedule's script runs on a real context is ./mcp-in-workerd.test.ts.
import { runInThisContext } from "node:vm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import type { LibraryItx } from "core-itx";
import { connectToMcp, followUpScript } from "./mcp.ts";

const SHOP = "https://petshop.test/mcp";
const NOW = Date.parse("2026-11-26T12:00:00Z");
const DAY_MS = 24 * 60 * 60_000;
const WORKING = {
  taskId: "task-1",
  status: "working" as const,
  statusMessage: "Counting the pets",
  createdAt: "2026-11-26T12:00:00Z",
  lastUpdatedAt: "2026-11-26T12:00:00Z",
  ttlMs: null,
  pollIntervalMs: 2000,
};
const REPORT = { content: [{ type: "text", text: "3 pets" }], structuredContent: { pets: 3 } };

// THE PIN of `carryTaskAnswers` (./mcp.ts): once the SDK hands a task answer to its caller, this
// fails, and the carrier can go.
test("the SDK's own client refuses a tool call that a server answers with a task", async () => {
  const client = new Client(
    { name: "bare", version: "1" },
    {
      versionNegotiation: { mode: "auto" },
      capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(SHOP), {
      fetch: (input, init) => contextOfFake().itx.fetch(new Request(input, init)),
    }),
  );
  await expect(client.callTool({ name: "make_report", arguments: {} })).rejects.toThrow(
    "Unsupported result type 'task' for tools/call",
  );
  await client.close();
});

test("a tool call that the server runs as a task answers the task at once, and sets the first ask", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const headers = { authorization: 'Bearer getSecret("/secrets/petshop")' };
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, { headers }, noWebhook);
  // exact: the task crosses as the server gave it, and the answer has nothing else
  expect(await mcp.callToolResult("make_report", { month: "November" })).toEqual({
    content: [],
    task: WORKING,
  });
  // the server answers with a task only to a client that declares the extension
  expect(context.sent.at(-1)).toMatchObject({
    method: "tools/call",
    capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } },
  });
  // the first ask after five seconds: the server asks for two at least
  const follow = { taskId: "task-1", tool: "make_report", since: NOW, waitMs: 5000 };
  expect(context).toMatchObject({
    schedules: [
      {
        set: {
          key: ["mcp-task", expect.stringMatching(/^[0-9a-f]{32}$/)],
          when: { afterMs: 5000 },
          events: [
            {
              type: "events.iterate.com/itx/run-requested",
              payload: {
                code: followUpScript({
                  server: SHOP,
                  options: { headers },
                  call: ["followTask", follow],
                  failed: {
                    type: "events.iterate.com/mcp/task-settled",
                    payload: {
                      server: SHOP,
                      tool: "make_report",
                      taskId: "task-1",
                      status: "lost",
                    },
                  },
                }),
              },
            },
          ],
        },
      },
    ],
    appended: [],
  });
  // the same answer from `callTool`, which a tool's own method calls
  expect(await mcp.callTool("make_report")).toMatchObject({ task: { taskId: "task-1" } });
  await mcp.close();
});

test("getTask and cancelTask name the task in Mcp-Name, as the extension asks", async () => {
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
  // exact: the task as the server states it
  expect(await mcp.getTask("task-1")).toEqual(WORKING);
  await mcp.cancelTask("task-1");
  expect(context.sent.slice(-2)).toMatchObject([
    { method: "tasks/get", name: "task-1", params: { taskId: "task-1" } },
    { method: "tasks/cancel", name: "task-1", params: { taskId: "task-1" } },
  ]);
  await mcp.close();
});

test("an answer that says it is a task and names no task is refused, and so is a follow that is none", async () => {
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
  await expect(mcp.callTool("make_no_task")).rejects.toThrow("taskId");
  await expect(mcp.followTask({ taskId: "task-1", waitMs: -1 })).rejects.toThrow("waitMs");
  expect(context).toMatchObject({ schedules: [], appended: [] });
  await mcp.close();
});

test.for([
  { name: "three times the wait before", waitMs: 5000, pollIntervalMs: 2000, afterMs: 15_000 },
  { name: "ten minutes at most", waitMs: 5 * 60_000, pollIntervalMs: 2000, afterMs: 10 * 60_000 },
  { name: "no sooner than the server asks", waitMs: 5000, pollIntervalMs: 60_000, afterMs: 60_000 },
  // the server's own word is bounded too: no wait is longer than the asking
  { name: "a day at most", waitMs: 5000, pollIntervalMs: 7 * DAY_MS, afterMs: DAY_MS },
  // so that every asking ends within its day, whatever its caller says of its start
  {
    name: "and an asking that names a start after now began now",
    since: NOW + 7 * DAY_MS,
    waitMs: 5000,
    pollIntervalMs: 2000,
    afterMs: 15_000,
  },
])(
  "an ask that finds the task at work sets the next ask: $name",
  async ({ since = NOW, waitMs, pollIntervalMs, afterMs }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    onTestFinished(() => void vi.useRealTimers());
    const context = contextOfFake();
    context.state({ ...WORKING, pollIntervalMs });
    const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
    expect(await mcp.followTask({ taskId: "task-1", tool: "make_report", since, waitMs })).toEqual({
      taskId: "task-1",
      status: "working",
    });
    expect(context).toMatchObject({
      schedules: [
        {
          set: {
            when: { afterMs },
            events: [
              {
                payload: {
                  code: expect.stringContaining(
                    JSON.stringify(JSON.stringify({ since: NOW, waitMs: afterMs })).slice(2, -2),
                  ),
                },
              },
            ],
          },
        },
      ],
      appended: [],
    });
    await mcp.close();
  },
);

test.for([
  {
    name: "a completed task, with the tool's whole result",
    task: { ...WORKING, status: "completed", statusMessage: "Counted", result: REPORT },
    settled: { status: "completed", statusMessage: "Counted", result: REPORT },
  },
  {
    name: "a failed task, with the server's error",
    task: { ...WORKING, status: "failed", error: { code: -32603, message: "the shop burned" } },
    settled: { status: "failed", error: { code: -32603, message: "the shop burned" } },
  },
  {
    name: "a cancelled task",
    task: { ...WORKING, status: "cancelled", statusMessage: "Cancelled by the shop" },
    settled: { status: "cancelled", statusMessage: "Cancelled by the shop" },
  },
  {
    name: "a task that asks for input, which this client gives none",
    task: { ...WORKING, status: "input_required", inputRequests: { name: { method: "x" } } },
    settled: { status: "input_required", inputRequests: { name: { method: "x" } } },
  },
  {
    name: "a task that the server knows no more",
    task: null,
    settled: { status: "lost", error: expect.stringContaining("Unknown task task-1") },
  },
  {
    name: "a task that still works a day after the asking began",
    task: WORKING,
    since: NOW - DAY_MS - 1,
    settled: { status: "lost", error: expect.stringContaining("a day after the asking began") },
  },
])(
  "an ask ends with one fact on the context, and no further ask: $name",
  async ({ task, since = NOW, settled }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    onTestFinished(() => void vi.useRealTimers());
    const context = contextOfFake();
    context.state(task);
    const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
    const follow = { taskId: "task-1", tool: "make_report", since, waitMs: 5000 };
    expect(await mcp.followTask(follow)).toEqual({ taskId: "task-1", status: settled.status });
    expect(context).toMatchObject({
      schedules: [],
      appended: [
        {
          type: "events.iterate.com/mcp/task-settled",
          // the task and the asking's start: a later asking of the same task writes its own
          idempotencyKey: expect.stringMatching(
            new RegExp(`^mcp/task-settled:[0-9a-f]{32}:${String(since)}$`),
          ),
          payload: { server: SHOP, tool: "make_report", taskId: "task-1", ...settled },
        },
      ],
    });
    await mcp.close();
  },
);

test("the script of an ask asks the server, and a task that has ended lands on the context", async () => {
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
  await mcp.callTool("make_report");
  context.state({ ...WORKING, status: "completed", result: REPORT });
  expect(await context.runScheduled(context.schedules[0])).toEqual({
    taskId: "task-1",
    status: "completed",
  });
  expect(context).toMatchObject({
    appended: [
      {
        type: "events.iterate.com/mcp/task-settled",
        payload: { tool: "make_report", status: "completed", result: REPORT },
      },
    ],
  });
  // the schedule that fired is gone, so nothing is cancelled and nothing is set
  expect(context.schedules).toHaveLength(1);
  await mcp.close();
});

test("followTask by a caller, beside the context's own ask, ends that ask: the end is written once", async () => {
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
  await mcp.callTool("make_report");
  context.state({ ...WORKING, status: "completed", result: REPORT });
  expect(await mcp.followTask({ taskId: "task-1" })).toEqual({
    taskId: "task-1",
    status: "completed",
  });
  // the ask that the call set would find the same end and write it again: it is cancelled
  expect(context.schedules.at(-1)).toEqual({ cancel: context.schedules[0]?.set?.key });
  expect(context.appended).toHaveLength(1);
  await mcp.close();
});

test("an ask that gets no answer twice, two minutes apart, tells the context that the task is lost", async () => {
  const context = contextOfFake();
  const mcp = await connectToMcp(context.itx, SHOP, {}, noWebhook);
  await mcp.callTool("make_report");
  context.state("unreachable");
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const asked = context.runScheduled(context.schedules[0]);
  const failure = expect(asked).rejects.toThrow("the shop is closed");
  // The first try ends on a real tick (the digest of the schedule's key), so the clock moves two
  // minutes at a time until the script has told the context.
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(context.appended).toHaveLength(1);
  });
  await failure;
  expect(context.sent.filter(({ method }) => method === "tasks/get")).toHaveLength(2);
  expect(context).toMatchObject({
    appended: [
      {
        type: "events.iterate.com/mcp/task-settled",
        payload: {
          server: SHOP,
          tool: "make_report",
          taskId: "task-1",
          status: "lost",
          error: expect.stringContaining("the shop is closed"),
        },
      },
    ],
  });
  // no ask after the first: nothing asks again
  expect(context.schedules).toHaveLength(1);
  await mcp.close();
});

const noWebhook = () => Promise.reject(new Error("no webhook in this test"));

type Scheduled = { set?: { key: unknown; when: unknown; events: unknown[] }; cancel?: unknown };

/** A context whose `fetch` reaches a fake server with the tool `make_report`, which the server
 *  runs as the task `task-1` for a client that declares MCP tasks, and the tool `make_no_task`,
 *  whose answer says it is a task and has no id. What it recorded: each request the server got
 *  (its method, its `Mcp-Name` header, its params, the capabilities it declared), each schedule
 *  set, and each event appended. `state` says what the server answers about the task from then
 *  on: a task, null for a task it does not know, or "unreachable" for a server whose answer is
 *  an internal error. `runScheduled` runs the script of a schedule as the context would. */
function contextOfFake() {
  let task: Record<string, unknown> | null | "unreachable" = WORKING;
  const DeclaresTasks = z.looseObject({
    "io.modelcontextprotocol/clientCapabilities": z.looseObject({
      extensions: z.looseObject({ "io.modelcontextprotocol/tasks": z.looseObject({}) }),
    }),
  });
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "fake-petshop", version: "1" });
    server.registerTool("make_report", {}, (ctx) =>
      DeclaresTasks.safeParse(ctx.mcpReq.envelope).success
        ? // the cast: the SDK's type of a tool's answer knows no task, and hands this one on
          ({ resultType: "task", ...WORKING } as never)
        : { content: [{ type: "text", text: "no task for this client" }] },
    );
    // the cast: as above
    server.registerTool(
      "make_no_task",
      {},
      () => ({ resultType: "task", status: "working" }) as never,
    );
    return server;
  });
  const sent: { method: string; name: string | null; params: unknown; capabilities: unknown }[] =
    [];
  const schedules: Scheduled[] = [];
  const fired = new Set<Scheduled | undefined>();
  const appended: unknown[] = [];
  const Sent = z.object({
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string(),
    params: z
      .looseObject({
        _meta: z
          .looseObject({ "io.modelcontextprotocol/clientCapabilities": z.unknown() })
          .optional(),
      })
      .optional(),
  });
  const itx = {
    fetch: async (request: Request) => {
      if (request.method !== "POST") return await handler.fetch(request);
      const {
        id,
        method,
        params: { _meta, ...params } = {},
      } = Sent.parse(await request.clone().json());
      sent.push({
        method,
        name: request.headers.get("mcp-name"),
        params,
        capabilities: _meta?.["io.modelcontextprotocol/clientCapabilities"],
      });
      // The SDK's server (2.1.0) answers "Method not found" to the tasks extension's own
      // methods, so a server of the extension answers them before it, as the dummy pet shop does.
      if (!method.startsWith("tasks/")) return await handler.fetch(request);
      if (task === "unreachable" || !task)
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: task
            ? { code: -32603, message: "the shop is closed" }
            : { code: -32602, message: "Unknown task task-1" },
        });
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { resultType: "complete", ...(method === "tasks/get" && task) },
      });
    },
    builtins: {
      schedules: {
        set: async (set: NonNullable<Scheduled["set"]>) => void schedules.push({ set }),
        get: async (key: unknown) => {
          // the newest word on a key decides whether its schedule stands, and one that fired is gone
          const last = schedules.findLast((row) =>
            [row.set?.key, row.cancel].some(
              (named) => JSON.stringify(named) === JSON.stringify(key),
            ),
          );
          return (last && !fired.has(last) && last.set) || null;
        },
        cancel: async (cancel: unknown) => void schedules.push({ cancel }),
      },
      append: async (event: unknown) => void appended.push(event),
    },
    // the cast: the connection uses `fetch`, its schedules and `append` alone of a context's itx
  } as unknown as LibraryItx;
  return {
    itx,
    sent,
    schedules,
    appended,
    state: (next: typeof task) => void (task = next),
    runScheduled: async (scheduled: Scheduled | undefined) => {
      // as the kernel: a schedule that fires is gone before its script runs
      fired.add(scheduled);
      const { code } = z
        .object({ payload: z.object({ code: z.string() }) })
        .parse(scheduled?.set?.events[0]).payload;
      // the script is the text of a function of the context's itx, as the kernel runs it
      const script: (itx: unknown) => Promise<unknown> = runInThisContext(`(${code})`);
      return await script({
        connectToMcp: (server: string, options: { headers?: Record<string, string> }) =>
          connectToMcp(itx, server, options, noWebhook),
        append: async (event: unknown) => void appended.push(event),
      });
    },
  };
}
