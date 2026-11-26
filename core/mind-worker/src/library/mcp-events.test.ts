// The events of another MCP server, as the connection of `itx.connectToMcp` asks for them (./mcp.ts
// `listEvents`, `subscribe`, `unsubscribe`, `pollEvents`, and the script that renews a
// subscription), against a fake server of MCP Events (SEP-3415) and a context that records its
// schedules. That a schedule's script runs on a real context is ./mcp-in-workerd.test.ts; the
// receiving end of a webhook is ../integrations/mcp.ts.
import { runInThisContext } from "node:vm";
import { createMcpHandler, McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import type { LibraryItx } from "core-itx";
import { connectToMcp, followUpScript } from "./mcp.ts";

const SHOP = "https://petshop.test/mcp";
const WEBHOOK = "https://iterate.mind.test/api/mcp-webhook?path=%2Fagents%2Fmain";
const NOW = Date.parse("2026-11-26T12:00:00Z");
const HOUR_MS = 60 * 60_000;

test("the client declares MCP Events, and a request that names an event carries the name in Mcp-Name", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.listEvents();
  await mcp.subscribe("pet.adopted", { species: "beagle" });
  await mcp.pollEvents("über.event");
  expect(context.sent.at(-1)?.capabilities).toMatchObject({
    extensions: { "io.modelcontextprotocol/events": {} },
  });
  expect(context.sent.map(({ method, name }) => [method, name]).slice(-3)).toEqual([
    ["events/list", null],
    ["events/subscribe", "pet.adopted"],
    // a name that is not plain ASCII: UTF-8 in base64, as the transport encodes a header's value
    ["events/poll", "=?base64?w7xiZXIuZXZlbnQ=?="],
  ]);
  await mcp.close();
});

test.for([
  { name: "in extensions, where the extension puts it", declared: "extensions" as const },
  { name: "as the top-level events of the design sketch", declared: "sketch" as const },
])(
  "a server that declares MCP Events $name is asked for every page of its events",
  async ({ declared }) => {
    const context = contextOfFake({ declared });
    const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
    expect((await mcp.listEvents()).map((event) => event.name)).toEqual([
      "pet.created",
      "pet.adopted",
      "pet.returned",
    ]);
    await mcp.close();
  },
);

test("a server that declares no MCP Events is sent no events request", async () => {
  const context = contextOfFake({ declared: "none" });
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  expect(await mcp.listEvents()).toEqual([]);
  const refused = `the MCP server ${SHOP} does not declare MCP Events`;
  await expect(mcp.subscribe("pet.adopted")).rejects.toThrow(refused);
  await expect(mcp.unsubscribe("pet.adopted")).rejects.toThrow(refused);
  await expect(mcp.pollEvents("pet.adopted")).rejects.toThrow(refused);
  expect(context.sent.filter(({ method }) => method.startsWith("events/"))).toEqual([]);
  expect(context).toMatchObject({ schedules: [] });
  await mcp.close();
});

test("subscribe asks for a day, hands the server's grant on, and sets the renewal on the context", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const headers = { authorization: 'Bearer getSecret("/secrets/petshop")' };
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, { headers }, webhook);
  // exact: the grant crosses as the server gave it
  expect(await mcp.subscribe("pet.adopted", { species: "beagle" })).toEqual({
    id: "sub_1",
    refreshBefore: new Date(NOW + HOUR_MS).toISOString(),
    cursor: "7",
    truncated: false,
    deliveryStatus: { active: true, lastError: null },
  });
  expect(context.sent.at(-1)?.params).toEqual({
    name: "pet.adopted",
    arguments: { species: "beagle" },
    delivery: { mode: "webhook", url: WEBHOOK, secret: "whsec_fake" },
    ttlMs: 24 * HOUR_MS,
  });
  // after two thirds of the hour, a script that subscribes again from the grant's cursor
  expect(context).toMatchObject({
    schedules: [
      {
        set: {
          key: ["mcp-subscription", expect.stringMatching(/^[0-9a-f]{32}$/)],
          when: { afterMs: 40 * 60_000 },
          events: [
            {
              type: "events.iterate.com/itx/run-requested",
              payload: {
                code: followUpScript({
                  server: SHOP,
                  options: { headers },
                  call: ["subscribe", "pet.adopted", { species: "beagle" }, { cursor: "7" }],
                  failed: {
                    type: "events.iterate.com/mcp/subscription-ended",
                    payload: {
                      server: SHOP,
                      name: "pet.adopted",
                      arguments: { species: "beagle" },
                    },
                  },
                }),
              },
            },
          ],
        },
      },
    ],
  });
  await mcp.close();
});

test.for([
  // sooner, and the kernel's loop guard would count the renewals as one fast chain
  { name: "a grant of a minute", grantMs: 60_000, afterMs: 2 * 60_000 },
  { name: "a grant of thirty days", grantMs: 30 * 24 * HOUR_MS, afterMs: 24 * HOUR_MS },
])("the renewal of $name is set within its bounds", async ({ grantMs, afterMs }) => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const context = contextOfFake({ grantMs });
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.subscribe("pet.adopted");
  expect(context.schedules).toMatchObject([{ set: { when: { afterMs } } }]);
  await mcp.close();
});

test("a grant that never lapses sets no renewal", async () => {
  const context = contextOfFake({ grantMs: null });
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  expect(await mcp.subscribe("pet.adopted")).toMatchObject({ refreshBefore: null });
  expect(context).toMatchObject({ schedules: [] });
  await mcp.close();
});

test("the renewal's script subscribes again from the cursor, which sets the next renewal", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.subscribe("pet.adopted", { species: "beagle" });
  const [first] = context.schedules;
  expect(await context.runScheduled(first)).toMatchObject({ id: "sub_1" });
  expect(context.sent.at(-1)).toMatchObject({
    method: "events/subscribe",
    params: { name: "pet.adopted", arguments: { species: "beagle" }, cursor: "7" },
  });
  // the same key, so the context holds one renewal for one subscription
  expect(context.schedules).toMatchObject([first, { set: { key: first?.set?.key } }]);
  expect(context).toMatchObject({ appended: [] });
  await mcp.close();
});

test("a renewal that fails twice, two minutes apart, tells the context that the subscription ended", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.subscribe("pet.adopted", { species: "beagle" });
  context.refuse("Forbidden: access was revoked");
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const renewed = context.runScheduled(context.schedules[0]);
  const failure = expect(renewed).rejects.toThrow("Forbidden: access was revoked");
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  await failure;
  expect(context.sent.filter(({ method }) => method === "events/subscribe")).toHaveLength(3);
  // the fact names the subscription and the server's own reason
  expect(context).toMatchObject({
    appended: [
      {
        type: "events.iterate.com/mcp/subscription-ended",
        payload: {
          server: SHOP,
          name: "pet.adopted",
          arguments: { species: "beagle" },
          error: expect.stringContaining("Forbidden: access was revoked"),
        },
      },
    ],
  });
  // no renewal after the first: nothing subscribes again
  expect(context.schedules).toHaveLength(1);
  await mcp.close();
});

test("unsubscribe ends the renewal first, and then asks the server", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.subscribe("pet.adopted", { species: "beagle" });
  const key = context.schedules[0]?.set?.key;
  await mcp.unsubscribe("pet.adopted", { species: "beagle" });
  expect(context.schedules.at(-1)).toEqual({ cancel: key });
  expect(context.sent.at(-1)).toMatchObject({
    method: "events/unsubscribe",
    params: {
      name: "pet.adopted",
      arguments: { species: "beagle" },
      delivery: { url: WEBHOOK },
    },
  });
  // a subscription that this context does not renew: the server is asked, and no schedule is touched
  await mcp.unsubscribe("pet.returned");
  expect(context.schedules).toHaveLength(2);
  // when the server refuses, the renewal has ended all the same
  await mcp.subscribe("pet.created");
  context.refuse("the shop is closed");
  await expect(mcp.unsubscribe("pet.created")).rejects.toThrow("the shop is closed");
  expect(context.schedules.at(-1)).toEqual({ cancel: context.schedules.at(-2)?.set?.key });
  await mcp.close();
});

test("unsubscribe ends the renewal also when the server declares MCP Events no more", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  await mcp.subscribe("pet.adopted");
  context.declare("none");
  // a later connection of the same context: the server's handshake names no events now
  const later = await connectToMcp(context.itx, SHOP, {}, webhook);
  await expect(later.unsubscribe("pet.adopted")).rejects.toThrow("does not declare MCP Events");
  expect(context.schedules.at(-1)).toEqual({ cancel: context.schedules[0]?.set?.key });
  expect(context.sent.filter(({ method }) => method === "events/unsubscribe")).toEqual([]);
  await mcp.close();
  await later.close();
});

test("pollEvents asks once, from the cursor it is given", async () => {
  const context = contextOfFake({});
  const mcp = await connectToMcp(context.itx, SHOP, {}, webhook);
  // exact: one poll's answer crosses as the server gave it
  expect(await mcp.pollEvents("pet.adopted", { species: "beagle" }, { cursor: "7" })).toEqual({
    events: [
      {
        eventId: "evt_8",
        name: "pet.adopted",
        timestamp: "2026-11-26T12:00:00Z",
        data: { id: "pet-1", name: "Goldie", species: "beagle" },
      },
    ],
    cursor: "8",
    truncated: false,
    hasMore: false,
    nextPollMs: 30_000,
  });
  expect(context.sent.at(-1)?.params).toEqual({
    name: "pet.adopted",
    arguments: { species: "beagle" },
    cursor: "7",
  });
  await mcp.close();
});

const webhook = () => Promise.resolve({ url: WEBHOOK, secret: "whsec_fake" });

type Scheduled = { set?: { key: unknown; when: unknown; events: unknown[] }; cancel?: unknown };

/** A context whose `fetch` reaches a fake server of MCP Events, and what it recorded: each request
 *  the server got (its method, its `Mcp-Name` header, its params, the capabilities it declared),
 *  each schedule set or cancelled, and each event appended. `runScheduled` runs the script of a
 *  schedule as the context would: with an `itx` whose `connectToMcp` is this connection's.
 *  `grantMs`: how long the server's grant lasts, or null for one that never lapses. `declared`:
 *  where the server declares MCP Events, which `declare` changes for every later connection. */
function contextOfFake({
  declared = "extensions",
  grantMs = HOUR_MS,
}: {
  declared?: "extensions" | "sketch" | "none";
  grantMs?: number | null;
}) {
  let declares = declared;
  let refusal: string | undefined;
  const refuseIfAsked = () => {
    if (refusal) throw new ProtocolError(-32024, refusal);
  };
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: "fake-petshop", version: "1" },
      {
        capabilities: {
          ...(declares === "extensions" && {
            extensions: { "io.modelcontextprotocol/events": {} },
          }),
          // the design sketch's place for it, which the SDK's type does not name
          ...(declares === "sketch" && { ...{ events: {} } }),
        },
      },
    );
    server.registerTool("unused", {}, () => ({ content: [] }));
    const AnyResult = z.looseObject({});
    const Named = z.looseObject({ name: z.string() });
    server.server.setRequestHandler(
      "events/list",
      { params: z.looseObject({ cursor: z.string().optional() }), result: AnyResult },
      ({ cursor }) => {
        const page = Number(cursor || 0);
        const name = ["pet.created", "pet.adopted", "pet.returned"][page];
        return {
          events: [{ name, delivery: ["webhook", "poll"] }],
          ...(page < 2 && { nextCursor: String(page + 1) }),
        };
      },
    );
    server.server.setRequestHandler(
      "events/subscribe",
      { params: Named, result: AnyResult },
      () => {
        refuseIfAsked();
        return {
          id: "sub_1",
          refreshBefore: grantMs === null ? null : new Date(Date.now() + grantMs).toISOString(),
          cursor: "7",
          truncated: false,
          deliveryStatus: { active: true, lastError: null },
        };
      },
    );
    server.server.setRequestHandler(
      "events/unsubscribe",
      { params: Named, result: AnyResult },
      () => {
        refuseIfAsked();
        return {};
      },
    );
    server.server.setRequestHandler("events/poll", { params: Named, result: AnyResult }, () => ({
      events: [
        {
          eventId: "evt_8",
          name: "pet.adopted",
          timestamp: "2026-11-26T12:00:00Z",
          data: { id: "pet-1", name: "Goldie", species: "beagle" },
        },
      ],
      cursor: "8",
      truncated: false,
      hasMore: false,
      nextPollMs: 30_000,
    }));
    return server;
  });
  const sent: { method: string; name: string | null; params: unknown; capabilities: unknown }[] =
    [];
  const schedules: Scheduled[] = [];
  const appended: unknown[] = [];
  const Sent = z.object({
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
      if (request.method === "POST") {
        const { method, params: { _meta, ...params } = {} } = Sent.parse(
          await request.clone().json(),
        );
        sent.push({
          method,
          name: request.headers.get("mcp-name"),
          params,
          capabilities: _meta?.["io.modelcontextprotocol/clientCapabilities"],
        });
      }
      return await handler.fetch(request);
    },
    builtins: {
      schedules: {
        set: async (set: NonNullable<Scheduled["set"]>) => void schedules.push({ set }),
        get: async (key: unknown) => {
          // the newest word on a key decides whether its schedule stands
          const last = schedules.findLast((row) =>
            [row.set?.key, row.cancel].some(
              (named) => JSON.stringify(named) === JSON.stringify(key),
            ),
          );
          return last?.set || null;
        },
        cancel: async (cancel: unknown) => void schedules.push({ cancel }),
      },
    },
    // the cast: the connection uses `fetch` and its schedules alone of a context's itx
  } as unknown as LibraryItx;
  return {
    itx,
    sent,
    schedules,
    appended,
    refuse: (message: string) => void (refusal = message),
    declare: (next: typeof declares) => void (declares = next),
    runScheduled: async (scheduled: Scheduled | undefined) => {
      const { code } = z
        .object({ payload: z.object({ code: z.string() }) })
        .parse(scheduled?.set?.events[0]).payload;
      // the script is the text of a function of the context's itx, as the kernel runs it
      const script: (itx: unknown) => Promise<unknown> = runInThisContext(`(${code})`);
      return await script({
        connectToMcp: (server: string, options: { headers?: Record<string, string> }) =>
          connectToMcp(itx, server, options, webhook),
        append: async (event: unknown) => void appended.push(event),
      });
    },
  };
}
