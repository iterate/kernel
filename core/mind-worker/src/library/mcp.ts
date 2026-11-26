import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import type { McpConnectionApi, McpConnectOptions, McpServerInfo } from "iterate/api";
import { keySortedForPrint } from "iterate/expression";
import { bytesToBase64, STEP_FORGIVEN_EVERY_MS } from "iterate/lib";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import { sha256Hex, type LibraryItx } from "core-itx";
import { subclassWithMethods } from "./connection.ts";

type McpWebhook = { url: string; secret: string };

type McpLiveClient = { client: Client; transport: StreamableHTTPClientTransport };

/** The extensions this client declares, in `initialize` and in each request of revision 2026-07-28.
 *  MCP Apps (modelcontextprotocol/ext-apps, 2026-01-26): the client may read a tool's `ui://`
 *  resource and draw it, so a server may offer its tools' views. MCP Events (SEP-3415): the client
 *  knows the extension. */
const MCP_EXTENSIONS = {
  "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
  "io.modelcontextprotocol/events": {},
};
/** A resource read answers at most this many characters of text and base64 in all: an event holds
 *  up to 8 million, and an MCP App's document is 0.1 to 5 MB as a rule. */
export const MCP_RESOURCE_MAX_CHARS = 8_000_000;
/** The lifetime this client suggests for a webhook subscription: a day, the longest that the
 *  extension recommends ("Recommended grants", SEP-3415). The server's grant decides. */
const MCP_SUBSCRIPTION_TTL_MS = 24 * 60 * 60_000;
/** How long the renewal's script waits before its second and last try. */
const MCP_RENEWAL_SECOND_TRY_MS = 2 * 60_000;

/** A tool named like one of the connection's own members is reachable through `callTool` only. */
export async function connectToMcp(
  itx: LibraryItx,
  url: string,
  options: McpConnectOptions,
  webhook: () => Promise<McpWebhook>,
): Promise<McpConnectionRpcTarget> {
  /** Every GET is answered 405: the older protocol's standing stream may be held open for good and
   *  keep this context resident, and nothing here listens. */
  const connect = async (): Promise<McpLiveClient> => {
    const client = new Client(
      { name: "iterate-context", version: "1" },
      {
        versionNegotiation: { mode: "auto" },
        capabilities: {
          extensions: MCP_EXTENSIONS,
        },
      },
    );
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: async (input, init) => {
        if (init?.method === "GET") return new Response(null, { status: 405 });
        const request = new Request(input, init);
        const eventName = eventNameHeaderOf(request.headers.get("mcp-method"), init?.body);
        if (eventName) request.headers.set("mcp-name", eventName);
        return itx.fetch(request);
      },
      requestInit: { headers: options.headers },
    });
    await client.connect(transport);
    return { client, transport };
  };
  const live = await connect();
  try {
    const { tools } = await live.client.listTools();
    const Connection = subclassWithMethods(
      McpConnectionRpcTarget,
      tools.map((tool) => tool.name),
      (self, name, args) => self.callTool(name, args as Record<string, unknown> | undefined),
    );
    return new Connection(itx, url, options, live, connect, webhook);
  } catch (error) {
    await end(live);
    throw error;
  }
}

async function end({ client, transport }: McpLiveClient) {
  await transport.terminateSession().catch(() => undefined);
  await client.close();
}

export class McpConnectionRpcTarget extends RpcTarget implements McpConnectionApi {
  readonly #itx: LibraryItx;
  /** The URL the context connected to: the name of the server in everything the connection
   *  answers about it, whatever the server calls itself. */
  readonly #server: string;
  readonly #options: McpConnectOptions;
  readonly #connect: () => Promise<McpLiveClient>;
  readonly #webhook: () => Promise<McpWebhook>;
  readonly #serverInfo: McpServerInfo;
  #live: Promise<McpLiveClient> | null;
  /** Whether the server declares MCP Events, once it is known (`#offersEvents`). */
  #eventsDeclared: boolean | undefined;
  constructor(
    itx: LibraryItx,
    server: string,
    options: McpConnectOptions,
    live: McpLiveClient,
    connect: () => Promise<McpLiveClient>,
    webhook: () => Promise<McpWebhook>,
  ) {
    super();
    this.#itx = itx;
    this.#server = server;
    this.#options = options;
    this.#live = Promise.resolve(live);
    this.#connect = connect;
    this.#webhook = webhook;
    this.#serverInfo = {
      protocolVersion: live.client.getNegotiatedProtocolVersion(),
      capabilities: live.client.getServerCapabilities(),
      serverInfo: live.client.getServerVersion(),
    };
  }
  async #client(): Promise<Client> {
    const live = (this.#live ??= this.#connect());
    try {
      return (await live).client;
    } catch (error) {
      if (this.#live === live) this.#live = null;
      throw error;
    }
  }
  serverInfo() {
    return this.#serverInfo;
  }
  /** Every page: with no cursor the SDK follows `nextCursor` to the end, and refuses a listing of
   *  more than 64 pages (its `listMaxPages`). */
  async listTools() {
    return (await (await this.#client()).listTools()).tools;
  }
  async #call(name: string, args: Record<string, unknown> | undefined) {
    const client = await this.#client();
    // a tool may run as long as a script may (the SDK's default stops it at 60 s)
    return await client.callTool({ name, arguments: args || {} }, { timeout: RUN_DEADLINE_MS });
  }
  async callToolResult(...[name, args]: Parameters<McpConnectionApi["callToolResult"]>) {
    return await this.#call(name, args);
  }
  async callTool(...[name, args]: Parameters<McpConnectionApi["callTool"]>) {
    const result = await this.#call(name, args);
    const text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    if (result.isError) throw new Error(`MCP tool ${name} failed: ${text || "no message"}`);
    if (result.structuredContent !== undefined) return result.structuredContent;
    if (text === "") return result;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  async readResource(uri: string) {
    const client = await this.#client();
    const { contents } = await client.readResource({ uri });
    // the SDK has checked the shape; the size is checked here, before it crosses to the caller
    let size = 0;
    for (const part of contents) size += ("text" in part ? part.text : part.blob).length;
    refuseOverBound(uri, size);
    return { contents };
  }
  // THE SKILLS OF ANOTHER SERVER (MCP's Skills extension, SEP-2640:
  // https://skills.extensions.modelcontextprotocol.io/specification/beta/skills). The SDK's
  // `SkillsClient` is the extension's host side: it checks each entry, and each file it reads
  // against its entry. A skill is that server's text, so it is data to whoever reads it: this
  // connection runs nothing of a skill, and gives a skill no reach.

  /** Every page. A server that does not declare the extension has no skill. A listing with an
   *  entry that breaks the extension's rules is refused, and the error names each such entry. */
  async listSkills() {
    return (await new SkillsClient(await this.#client()).list()).skills;
  }
  async getSkill(uri: string) {
    return (await new SkillsClient(await this.#client()).get(uri)).skill;
  }
  async readSkill(...[uri, file]: Parameters<McpConnectionApi["readSkill"]>) {
    const skills = new SkillsClient(await this.#client());
    // The entry as the server has it now. The extension asks a host to check a file against the
    // entry that it holds, and this connection holds none between two calls.
    const { skill } = await skills.get(uri);
    const read = await skills.read(skill, file);
    // text as the server sent it, and any other file as base64
    const blob = read.text ? undefined : bytesToBase64(read.bytes);
    refuseOverBound(read.uri, (read.text || blob || "").length);
    return {
      server: this.#server,
      uri: read.uri,
      mimeType: read.mimeType,
      text: read.text || undefined,
      blob,
      verified: read.verified,
    };
  }
  // THE EVENTS OF ANOTHER SERVER (MCP Events, SEP-3415:
  // https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx).
  // Of the extension's three delivery modes this client subscribes by WEBHOOK: the server POSTs
  // each event to the mind, and no connection is held open. `pollEvents` is one poll. The push
  // mode is a request held open for good, which would keep the context resident, so it has none.

  /** WHETHER THE SERVER DECLARES MCP EVENTS: a client sends no `events/*` request to one that does
   *  not. The extension's place for it is `capabilities.extensions`. Servers written for ChatGPT
   *  declare the top-level `capabilities.events` of the design sketch that came before (SEP-3415,
   *  "Backward Compatibility"), and the SDK keeps no capability that it does not know. So a
   *  server with no entry in `extensions` is asked `server/discover` once more, and that answer
   *  is read whole. A connection of a revision before 2026-07-28 has no `server/discover`, and
   *  no MCP Events: the extension is defined from that revision on. */
  async #offersEvents() {
    if (this.#eventsDeclared !== undefined) return this.#eventsDeclared;
    const { capabilities, protocolVersion } = this.#serverInfo;
    if (EventsInExtensions.safeParse(capabilities).success) return (this.#eventsDeclared = true);
    if (!protocolVersion || protocolVersion < "2026-07-28") return (this.#eventsDeclared = false);
    const discovered = await (
      await this.#client()
    ).request({ method: "server/discover" }, z.looseObject({ capabilities: z.unknown() }));
    return (this.#eventsDeclared = EventsInSketch.safeParse(discovered.capabilities).success);
  }
  async #refuseWithoutEvents() {
    if (!(await this.#offersEvents()))
      throw new Error(`the MCP server ${this.#server} does not declare MCP Events`);
  }
  async listEvents() {
    if (!(await this.#offersEvents())) return [];
    const client = await this.#client();
    const events: z.output<typeof EventsPage>["events"] = [];
    let cursor: string | undefined;
    // the bound of the SDK's own listings (`listMaxPages`)
    for (let page = 0; page < 64; page++) {
      const listed = await client.request(
        { method: "events/list", params: cursor ? { cursor } : {} },
        EventsPage,
      );
      events.push(...listed.events);
      if (!listed.nextCursor) return events;
      cursor = listed.nextCursor;
    }
    throw new Error(`the MCP server ${this.#server} lists its events on more than 64 pages`);
  }
  async pollEvents(...[name, args, options]: Parameters<McpConnectionApi["pollEvents"]>) {
    await this.#refuseWithoutEvents();
    const client = await this.#client();
    return await client.request(
      {
        method: "events/poll",
        params: {
          name,
          arguments: args || {},
          cursor: options?.cursor,
          maxEvents: options?.maxEvents,
        },
      },
      EventsPolled,
    );
  }
  async subscribe(...[name, args, options]: Parameters<McpConnectionApi["subscribe"]>) {
    await this.#refuseWithoutEvents();
    const client = await this.#client();
    const { url, secret } = await this.#webhook();
    const subscription = await client.request(
      {
        method: "events/subscribe",
        params: {
          name,
          arguments: args || {},
          delivery: { mode: "webhook", url, secret },
          ttlMs: MCP_SUBSCRIPTION_TTL_MS,
          cursor: options?.cursor,
        },
      },
      Subscription,
    );
    // only a server that was asked for no expiry may grant none, and this client does not ask
    if (!subscription.refreshBefore) return subscription;
    // THE RENEWAL. A subscription lapses at `refreshBefore` unless the client subscribes again,
    // and a context may be asleep by then. So the context's own schedule runs a script that
    // subscribes again (`renewalScript`), which sets the next schedule: the schedule is the
    // record that this context holds the subscription, and `itx.schedules.list()` shows it.
    //
    // After two thirds of the grant: the script's two tries have the last third. No sooner than
    // the kernel's loop guard forgives a step (core/itx/src/cause.ts): each renewal is one step
    // of one chain, and a chain that goes faster is refused at its sixteenth step. No later than
    // the lifetime this client asked for.
    const lifetimeMs = Date.parse(subscription.refreshBefore) - Date.now();
    await this.#itx.builtins.schedules.set({
      key: await this.#renewalKey(name, args),
      when: {
        afterMs: Math.min(
          MCP_SUBSCRIPTION_TTL_MS,
          Math.max(STEP_FORGIVEN_EVERY_MS, Math.floor((lifetimeMs * 2) / 3)),
        ),
      },
      events: [
        {
          type: "events.iterate.com/itx/run-requested",
          payload: {
            code: renewalScript({
              server: this.#server,
              options: this.#options,
              name,
              arguments: args || {},
              cursor: subscription.cursor || undefined,
            }),
          },
        },
      ],
    });
    return subscription;
  }
  async unsubscribe(...[name, args]: Parameters<McpConnectionApi["unsubscribe"]>) {
    // The renewal goes first: whatever the server answers below, and whether it still declares
    // the extension, a subscription that nobody renews lapses at its `refreshBefore`.
    const key = await this.#renewalKey(name, args);
    if (await this.#itx.builtins.schedules.get(key)) await this.#itx.builtins.schedules.cancel(key);
    await this.#refuseWithoutEvents();
    const client = await this.#client();
    const { url } = await this.#webhook();
    await client.request(
      { method: "events/unsubscribe", params: { name, arguments: args || {}, delivery: { url } } },
      z.looseObject({}),
    );
  }
  /** The key of a subscription's renewal among the context's schedules. It names what the
   *  extension's own subscription key names, as far as the client knows it: the server, how the
   *  client signs in there (two accounts are two subscriptions), the event and its arguments. */
  async #renewalKey(name: string, args: Record<string, unknown> | undefined) {
    const subscription = [this.#server, this.#options, name, args || {}];
    return [
      "mcp-subscription",
      (await sha256Hex(JSON.stringify(subscription, keySortedForPrint))).slice(0, 32),
    ] satisfies [string, string];
  }
  async close() {
    const live = this.#live;
    this.#live = null;
    const ended = await live?.catch(() => null);
    if (ended) await end(ended);
  }
  [Symbol.dispose](): void {
    void this.close();
  }
}

/** What a read answers crosses to the caller only within `MCP_RESOURCE_MAX_CHARS`. */
function refuseOverBound(uri: string, size: number) {
  if (size > MCP_RESOURCE_MAX_CHARS)
    throw new Error(
      `MCP resource ${uri} has more than ${String(MCP_RESOURCE_MAX_CHARS)} characters`,
    );
}

/** THE SCRIPT THAT A RENEWAL'S SCHEDULE RUNS on the subscribing context, as that context's own
 *  code: it subscribes again, and `subscribe` sets the next renewal. It tries twice, so a server
 *  that restarts keeps its subscriber. When both tries fail nothing renews the subscription any
 *  more: it lapses at its `refreshBefore`, and the script tells the context with
 *  `events.iterate.com/mcp/subscription-ended`, so that the end is no silence. The values go in
 *  as JSON text, so no value is read as code. */
export function renewalScript(subscription: {
  server: string;
  options: McpConnectOptions;
  name: string;
  arguments: Record<string, unknown>;
  cursor?: string;
}) {
  return [
    "async (itx) => {",
    `  const { server, options, name, arguments: args, cursor } = JSON.parse(${JSON.stringify(JSON.stringify(subscription))});`,
    "  let failure;",
    `  for (const waitMs of [0, ${String(MCP_RENEWAL_SECOND_TRY_MS)}]) {`,
    "    await new Promise((resolve) => setTimeout(resolve, waitMs));",
    "    try {",
    "      return await (await itx.connectToMcp(server, options)).subscribe(name, args, { cursor });",
    "    } catch (error) {",
    "      failure = error;",
    "    }",
    "  }",
    "  const error = String((failure && failure.message) || failure).slice(0, 1000);",
    "  await itx.append({",
    '    type: "events.iterate.com/mcp/subscription-ended",',
    "    payload: { server, name, arguments: args, error },",
    "  });",
    "  throw failure;",
    "}",
  ].join("\n");
}

/** MCP Events' routing header (SEP-3415, "Streamable HTTP: Routing Headers"): a request that
 *  names an event carries the name in `Mcp-Name`, as a tool call carries its tool's. The SDK
 *  writes that header for the base protocol's methods alone and takes none from its caller, so
 *  it is written here, from the body that the SDK made. Only a request of revision 2026-07-28 has
 *  `Mcp-Method`, and only such a request gets the header. A name that is not plain ASCII goes as
 *  UTF-8 in base64, as the transport encodes a header's value. */
function eventNameHeaderOf(method: string | null, body: unknown) {
  if (!method?.startsWith("events/") || typeof body !== "string") return undefined;
  const named = NamesAnEvent.safeParse(JSON.parse(body));
  if (!named.success) return undefined;
  const { name } = named.data.params;
  return /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(name) && !name.startsWith("=?base64?")
    ? name
    : `=?base64?${bytesToBase64(new TextEncoder().encode(name))}?=`;
}

// An MCP server's answers are untrusted network data.

const NamesAnEvent = z.object({ params: z.object({ name: z.string().min(1) }) });

/** A server's capabilities that declare MCP Events in the extension's own place. */
const EventsInExtensions = z.looseObject({
  extensions: z.looseObject({ "io.modelcontextprotocol/events": z.looseObject({}) }),
});
/** A server's capabilities that declare MCP Events as the design sketch did. */
const EventsInSketch = z.looseObject({ events: z.looseObject({}) });

const EventsPage = z.object({
  events: z.array(
    z.looseObject({
      name: z.string(),
      description: z.string().optional(),
      delivery: z.array(z.string()),
    }),
  ),
  nextCursor: z.string().optional(),
});

const EventsPolled = z.object({
  events: z.array(
    z.looseObject({
      eventId: z.string(),
      name: z.string(),
      timestamp: z.string(),
      data: z.unknown(),
    }),
  ),
  cursor: z.string().nullish(),
  truncated: z.boolean().optional(),
  hasMore: z.boolean().optional(),
  nextPollMs: z.number().optional(),
});

/** `refreshBefore` null: never lapses. A time that no clock reads is refused, since the renewal is
 *  set by it. */
const Subscription = z.object({
  id: z.string(),
  refreshBefore: z
    .string()
    .refine((time) => !Number.isNaN(Date.parse(time)), "refreshBefore is not a time")
    .nullable(),
  cursor: z.string().nullish(),
  truncated: z.boolean().optional(),
  deliveryStatus: z.record(z.string(), z.unknown()).optional(),
});
