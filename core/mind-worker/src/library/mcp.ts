import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { RpcTarget } from "capnweb";
import { z } from "zod";
import type { McpConnectionApi, McpConnectOptions, McpServerInfo } from "iterate/api";
import { bytesToBase64 } from "iterate/lib";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import type { LibraryItx } from "core-itx";
import { subclassWithMethods } from "./connection.ts";

type McpWebhook = { url: string; secret: string };

type McpLiveClient = { client: Client; transport: StreamableHTTPClientTransport };

/** The MCP Apps extension (modelcontextprotocol/ext-apps, 2026-01-26): a client that declares it
 *  may read a tool's `ui://` resource and draw it. A server may then offer its tools' views. */
const MCP_APPS = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } };
/** A resource read answers at most this many characters of text and base64 in all: an event holds
 *  up to 8 million, and an MCP App's document is 0.1 to 5 MB as a rule. */
export const MCP_RESOURCE_MAX_CHARS = 8_000_000;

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
          extensions: MCP_APPS,
        },
      },
    );
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: async (input, init) =>
        init?.method === "GET"
          ? new Response(null, { status: 405 })
          : itx.fetch(new Request(input, init)),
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
    return new Connection(url, live, connect, webhook);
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
  /** The URL the context connected to: the name of the server in everything the connection
   *  answers about it, whatever the server calls itself. */
  readonly #server: string;
  readonly #connect: () => Promise<McpLiveClient>;
  readonly #webhook: () => Promise<McpWebhook>;
  readonly #serverInfo: McpServerInfo;
  #live: Promise<McpLiveClient> | null;
  constructor(
    server: string,
    live: McpLiveClient,
    connect: () => Promise<McpLiveClient>,
    webhook: () => Promise<McpWebhook>,
  ) {
    super();
    this.#server = server;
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
  async listEvents() {
    const client = await this.#client();
    return (await client.request({ method: "events/list", params: {} }, EventsList)).events;
  }
  async subscribe(...[name, args]: Parameters<McpConnectionApi["subscribe"]>) {
    const client = await this.#client();
    const { url, secret } = await this.#webhook();
    return await client.request(
      {
        method: "events/subscribe",
        params: { name, arguments: args || {}, delivery: { mode: "webhook", url, secret } },
      },
      Subscription,
    );
  }
  async unsubscribe(...[name, args]: Parameters<McpConnectionApi["unsubscribe"]>) {
    const client = await this.#client();
    const { url } = await this.#webhook();
    await client.request(
      { method: "events/unsubscribe", params: { name, arguments: args || {}, delivery: { url } } },
      z.looseObject({}),
    );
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

// An MCP server's answers are untrusted network data.

const EventsList = z.object({
  events: z.array(
    z.looseObject({
      name: z.string(),
      description: z.string().optional(),
      delivery: z.array(z.string()),
    }),
  ),
});

/** `refreshBefore` null: never lapses. */
const Subscription = z.object({ id: z.string(), refreshBefore: z.string().nullable() });
