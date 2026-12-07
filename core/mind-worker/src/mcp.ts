import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { contextAt, type Caller } from "core-itx";
import { bytesToBase64, errorCode } from "iterate/lib";
import { stampedCallerOf } from "iterate/principal";
import { z } from "zod";
import { skillCatalog, type SkillCatalog } from "./mcp-skills.ts";

export type McpConfigCall = (
  client: McpClient,
  method: string,
  args: unknown[],
) => Promise<unknown>;

type McpClient = { name?: string; version?: string; person?: unknown; member?: unknown };

export async function serveMcp(
  request: Request,
  readSignedFile: ReadSignedFile,
  config?: McpConfigCall,
): Promise<Response> {
  const caller = stampedCallerOf(request);
  if (!caller.principal) return new Response("Sign in\n", { status: 401 });
  return mcpResponse(request, caller, { name: "iterate-mind", run: readSignedFile, config });
}

export const serveMcpRun = (message: Request, caller: Caller, readSignedFile: ReadSignedFile) =>
  mcpResponse(message, caller, { name: "iterate-mind", run: readSignedFile });

const runInstructions =
  "One tool, `run({ script })`, runs a script of yours against this iterate mind. Its description is the guide: how to inspect the mind, change its code and read the platform's source.";

const runAnswerShapes =
  "Some calls answer an object, not an array: `.filter` or `.map` on the answer itself throws. `repo.listFiles()` answers `{ commitOid, paths }`: the array is `.paths`. `repo.files()` answers a record of each file's text by its path: use `Object.keys` or `Object.entries`. `readEvents(afterOffset, limit)` answers `{ events, scannedThroughOffset, atHead }`. `itx.telemetry.query(sql)` answers `{ rows, sql }`. `repo.readFile(path)` answers `null` for a file that the repo does not have. A method of the mind's own code (`itx.config.…`) answers what that code returns, often an object that holds the list. When you have not seen a value's shape, return the value or its `Object.keys` first, and chain on it in your next call.";

const runDescription = [
  "Evaluate a JavaScript function, `async (itx) => { ... }`, with an `itx` handle that inherits the mind's root `/` capabilities. Each call runs the complete script in a worker, for at most ten minutes: await every operation and return a JSON-serializable result. No variable survives a call, so carry state in returned results or in the mind. Every call and its settlement are logged on this MCP session's context under `/mcp/runs/…` (off `/`) with your principal and grant, and what your script writes carries them too.",
  'Start by reading who this context is, the mind\'s URL, and every capability with its description:\n```json\n{"script": "async (itx) => ({ context: await itx.whoami(), url: await itx.url(), capabilities: (await itx.rewriteRules.list()).map((rule) => [rule.match, rule.description]) })"}\n```',
  '`itx.cd("/path")` addresses another context of this mind.',
  runAnswerShapes,
  'A result is JSON, and JSON is text to you. To SEE image files of the mind (`itx.files`), return their paths under the key `"itx/images"`: `return { note: "the page", "itx/images": ["/shots/page.png"] }`. Each arrives as an image beside the result: PNG, JPEG, GIF or WebP, at most 8 files and 5 MiB in all. `"itx/images-left-out"` in the result says which files did not come, and why.',
  'The mind\'s code is the config repo, `itx.repos.get("/repos/config")`: `listFiles()` and `readFile(path)` read it. Its `AGENTS.md` is the guide to this mind\'s code: read it before you change a file. `package.json` names the main module in `"main"` (`worker.ts`); its default export is a class that extends `RpcTarget` (`cloudflare:workers`) and is given its capabilities, `constructor(caps)`: `caps.getItx`, `caps.fetch`, `caps.waitUntil` (`StatelessCapabilities` of `iterate/sdk`). It reads no `env` and no `ctx`, and publication refuses a `WorkerEntrypoint`, a `DurableObject` and an export that is no function. Files may be TypeScript (types are stripped, not checked) or JavaScript and import each other by relative path. `iterate/*` and `zod` come from the platform; any other package is listed in `package.json` `dependencies` and fetched from npm through esm.sh (a package that needs Node.js builtins is refused).',
  "A commit to the config repo publishes the mind a few seconds after it lands. `commitFiles({ message, changes, parent })` takes the whole new content of each changed file (`{ path, content }`, or `{ path, delete: true }`; `mode: '100755'` beside the content makes the file executable). There is no patch operation: change the text inside your script, and the file never has to pass through your context. Pass the tip you read as `parent`, so the commit is refused if main moved meanwhile. The commit is authored by you unless it names an `author`; end its message with `Via: <your name>` so it says which agent did the work. Every commit gets one outcome event on `/`, `worker-updated` or `worker-update-failed`, and a failure's `payload.error` says why the commit is not live. The outcome names its commit in `payload.trigger.commitOid`. The `payload` filter of `waitForEvent` compares top-level fields alone, so it cannot name that commit: read where the log of `/` ends before the commit, then take each outcome after that offset until one names your commit. Read and wait through `itx.cd('/')`: a bare `itx.readEvents` or `itx.waitForEvent` reads this session's own log under `/mcp/runs/…`, where no outcome lands.",
  "Change a file and wait for its outcome (this writes to the repo; replace the path and the text with your edit):\n```json\n{\"script\": \"async (itx) => { const repo = itx.repos.get('/repos/config'); const tip = await repo.tip(); const source = await repo.readFile('worker.ts', { commitOid: tip }); const next = source.replace('Homepage of mind ', 'Welcome to '); if (next === source) throw new Error('the homepage text is not in worker.ts'); const root = itx.cd('/'); const head = (await root.readEvents(Number.MAX_SAFE_INTEGER, 1)).scannedThroughOffset; const { commitOid } = await repo.commitFiles({ message: 'Change the homepage greeting\\\\n\\\\nVia: Claude Code', parent: tip, changes: [{ path: 'worker.ts', content: next }] }); let outcome, after = head; do { outcome = await root.waitForEvent({ type: ['events.iterate.com/mind/worker-updated', 'events.iterate.com/mind/worker-update-failed'], afterOffset: after, timeoutMs: 120000 }); after = outcome.offset; } while (outcome.payload.trigger?.commitOid !== commitOid); if (outcome.payload.error) throw new Error(outcome.payload.error); return { commitOid, outcome: outcome.type }; }\"}\n```",
  'Once `worker-updated` has landed, every request is served at that commit: fetch `await itx.url()`, the mind\'s apex, with `itx.fetch` and check the page before you report success. To try a change with no commit, run the candidate as a worker: `(await itx.workers.get({ source: { ...(await itx.repos.get("/repos/config").files()), "worker.ts": candidateSource } }).fetch(new Request(await itx.url()))).text()`, the repo\'s files under their repo paths with your edits over them.',
  "The source code for all of this is public at https://github.com/iterate/core: read it before you guess how anything here works. List the files first: https://data.jsdelivr.com/v1/packages/gh/iterate/core@main?structure=flat (`files[].name`, each a path with a leading `/`; the list can be hours behind). GitHub's own list, https://api.github.com/repos/iterate/core/git/trees/main?recursive=1 (`tree[].path`), is exact, but GitHub allows 60 listings an hour to everyone behind one address, so through this tool it often answers 403. Then read `core/AGENTS.md`, then the file you need at `https://raw.githubusercontent.com/iterate/core/main/<path>`. To find where something is implemented, fetch the likely files in one script, search their text there, and return only the lines that match. `main` can differ from the code this mind runs: where they disagree, what a call answers is right. Through this tool: `async (itx) => (await itx.fetch(new Request(url))).text()`.",
].join("\n\n");

const validator = new CfWorkerJsonSchemaValidator();

const SHOWN_IMAGES_KEY = "itx/images";
const MAX_SHOWN_IMAGES = 8;
const MAX_SHOWN_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SHOWN_PATH_LENGTH = 1024;
const SHOWN_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const ShownImages = z.looseObject({ [SHOWN_IMAGES_KEY]: z.array(z.string()) });
const ListedFiles = z.array(
  z.object({
    path: z.string(),
    contentType: z.string().optional(),
    size: z.number().optional(),
    url: z.string().optional(),
    error: z.string().optional(),
  }),
);

type ReadSignedFile = (url: string) => Promise<Response>;

const listShownFiles = (paths: string[]) => `async (itx) =>
  Promise.all(${JSON.stringify(paths)}.map(async (path) => {
    try {
      const file = itx.files.get(path);
      const head = await file.head();
      if (!head) return { path, error: "no such file" };
      const isShown = ${JSON.stringify([...SHOWN_IMAGE_TYPES])}.includes(String(head.contentType).split(";")[0].trim().toLowerCase()) && head.size > 0 && head.size <= ${MAX_SHOWN_IMAGE_BYTES};
      return { path, contentType: head.contentType, size: head.size, ...(isShown && { url: (await file.url({ expiresInSeconds: 60 })).url }) };
    } catch (error) {
      return { path, error: String(error?.message ?? error).slice(0, 200) };
    }
  }))`;

async function bodyUpTo(
  response: Response,
  limit: number,
): Promise<{ body?: Uint8Array; read: number }> {
  if (!response.ok || !response.body) return { read: 0 };
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    return { read: 0 };
  }
  const chunks: Uint8Array[] = [];
  let read = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      if (read > limit) {
        await reader.cancel();
        return { read };
      }
      chunks.push(value);
    }
  } catch {
    return { read };
  }
  const body = new Uint8Array(read);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return { body, read };
}

const shownTypeOf = (contentType: string | null | undefined) =>
  (contentType || "").split(";")[0].trim().toLowerCase();

export async function shownImages(
  value: unknown,
  list: (paths: string[]) => Promise<unknown>,
  read: ReadSignedFile,
): Promise<{
  value: unknown;
  namesImages: boolean;
  images: { type: "image"; mimeType: string; data: string }[];
}> {
  const named = ShownImages.safeParse(value);
  if (!named.success || named.data[SHOWN_IMAGES_KEY].length === 0)
    return { value, namesImages: false, images: [] };
  const paths = [...new Set(named.data[SHOWN_IMAGES_KEY])];
  const leftOut = new Map<string, string>();
  if (paths.length > MAX_SHOWN_IMAGES)
    leftOut.set(
      `(${paths.length - MAX_SHOWN_IMAGES} more paths)`,
      `not looked up: at most ${MAX_SHOWN_IMAGES} files`,
    );
  const looked: string[] = [];
  for (const path of paths.slice(0, MAX_SHOWN_IMAGES)) {
    if (path.length > MAX_SHOWN_PATH_LENGTH)
      leftOut.set(
        `${path.slice(0, 64)}…`,
        `a path of more than ${MAX_SHOWN_PATH_LENGTH} characters`,
      );
    else looked.push(path);
  }
  const listed = ListedFiles.safeParse(
    looked.length > 0 ? await list(looked).catch(() => undefined) : [],
  );
  const rows =
    listed.success &&
    listed.data.length === looked.length &&
    listed.data.every((file, index) => file.path === looked[index])
      ? listed.data
      : [];
  if (rows.length === 0) for (const path of looked) leftOut.set(path, "the lookup failed");
  const images: { type: "image"; mimeType: string; data: string }[] = [];
  let budget = MAX_SHOWN_IMAGE_BYTES;
  for (const file of rows) {
    if (file.error) leftOut.set(file.path, file.error);
    else if (!SHOWN_IMAGE_TYPES.has(shownTypeOf(file.contentType)))
      leftOut.set(
        file.path,
        `not a PNG, JPEG, GIF or WebP image: ${file.contentType || "no content type"}`,
      );
    else if (!file.size) leftOut.set(file.path, "an empty file");
    else if (file.size > budget || !file.url)
      leftOut.set(file.path, `more than ${MAX_SHOWN_IMAGE_BYTES} bytes of images in all`);
    else {
      const { url } = file;
      const answer = await Promise.resolve()
        .then(() => read(url))
        .then(async (response) => ({
          mimeType: shownTypeOf(response.headers.get("content-type")),
          ...(await bodyUpTo(response, budget)),
        }))
        .catch(() => undefined);
      budget -= answer?.read || 0;
      if (answer?.body?.byteLength && SHOWN_IMAGE_TYPES.has(answer.mimeType))
        images.push({ type: "image", mimeType: answer.mimeType, data: bytesToBase64(answer.body) });
      else leftOut.set(file.path, "the read failed, or the file changed after the lookup");
    }
  }
  return {
    images,
    namesImages: true,
    value: leftOut.size
      ? { ...named.data, "itx/images-left-out": Object.fromEntries(leftOut) }
      : value,
  };
}

type Served = { name: string; run?: ReadSignedFile; config?: McpConfigCall };

type Said = {
  instructions?: string;
  tools?: z.infer<typeof ConfigTools>;
  skills?: SkillCatalog;
  failed?: string[];
};

const CONFIG_ANSWER_TIMEOUT_MS = 5000;
const ConfigInstructions = z.string().max(16_384);
const ConfigTools = z
  .array(
    z.object({
      name: z.string().regex(/^[A-Za-z_][\w-]{0,63}$/),
      title: z.string().max(256).optional(),
      description: z.string().max(16_384).optional(),
      inputSchema: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(128);
const ConfigSkillFiles = z.record(z.string(), z.union([z.string(), z.instanceof(Uint8Array)]));

const NO_TOOL_NAMES: ReadonlySet<string> = new Set([
  "instructions",
  "tools",
  "skills",
  "constructor",
  "fetch",
]);

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const CACHEABLE = { resultType: "complete", ttlMs: 60_000, cacheScope: "private" } as const;
const UriParams = z.looseObject({ uri: z.string() });
const AnyResult = z.looseObject({});

async function askConfig<T>(
  ask: () => Promise<unknown>,
  schema: z.ZodType<T>,
  what: string,
  failed: (why: string) => void,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let why = "threw an error";
  try {
    const answer = await Promise.race([
      ask(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          why = `gave no answer in ${CONFIG_ANSWER_TIMEOUT_MS} ms`;
          reject(new Error(`no answer in ${CONFIG_ANSWER_TIMEOUT_MS} ms`));
        }, CONFIG_ANSWER_TIMEOUT_MS);
      }),
    ]);
    if (!answer) return undefined;
    const parsed = schema.safeParse(answer);
    if (parsed.success) return parsed.data;
    why = "answered what the platform cannot use";
    throw new Error(`not the expected shape: ${parsed.error.issues[0]?.message || "invalid"}`);
  } catch (error) {
    console.warn({
      event: "mcp.config-target-failed",
      what,
      message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
    failed(why);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const configFailedNote = (failed: string[]) =>
  `THIS MIND'S OWN MCP SETTINGS FAILED, and the platform's defaults answer in their place. What failed: ${failed.join("; ")}. Tell the person you work for: the mind's own instructions, tools or skills can be missing here. \`run\` works. The class that failed is in the mind's config repo (\`mcp.ts\` in the default config), and the mind Worker's log says why (\`mcp.config-target-failed\`).`;

const ensuredMcpRunContexts = new Set<string>();

function sanitizeMcpSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
}

export function mcpRunContextPath(
  request: Pick<Request, "headers">,
  caller: Caller,
  client: McpClient,
): string {
  const sessionId = request.headers.get("mcp-session-id");
  if (sessionId && sessionId.trim()) return `/mcp/runs/s-${sanitizeMcpSlug(sessionId)}`;
  if (caller.principal?.actor) return `/mcp/runs/${sanitizeMcpSlug(caller.principal.actor)}`;
  if (client.name) return `/mcp/runs/${sanitizeMcpSlug(client.name)}`;
  return "/mcp/runs/default";
}

export function mcpSessionOf(request: Pick<Request, "headers">): string | undefined {
  const session = request.headers.get("x-iterate-session")?.trim();
  return session && /^\/[^@]+$/.test(session) ? session : undefined;
}

async function ensureMcpRunContext(path: string): Promise<void> {
  if (ensuredMcpRunContexts.has(path)) return;
  await contextAt(path).invoke(
    [
      "itx",
      "builtins",
      [
        "append",
        {
          type: "events.iterate.com/itx/rewrite-rule-configured",
          idempotencyKey: "mcp-run-parent-root",
          payload: {
            match: "itx",
            target: ["itx", ["cd", "/"]],
            description: "MCP run context inherits the mind root's capabilities",
          },
        },
      ],
    ],
    [],
    { principal: null, platform: true },
  );
  ensuredMcpRunContexts.add(path);
}

function buildServer(
  caller: Caller,
  served: Served,
  said: Said,
  client: McpClient,
  runPath: string,
  session: string | undefined,
): McpServer {
  const own = said.instructions || (served.run ? runInstructions : undefined);
  const instructions = said.failed && own ? `${configFailedNote(said.failed)}\n\n${own}` : own;
  const mcpServer = new McpServer(
    { name: served.name, version: "0.1.0" },
    instructions ? { instructions } : {},
  );
  const { config } = served;
  for (const tool of said.tools || []) {
    if (NO_TOOL_NAMES.has(tool.name) || (served.run && tool.name === "run") || !config) continue;
    mcpServer.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema(
          (tool.inputSchema || { type: "object" }) as Parameters<typeof fromJsonSchema>[0],
          validator,
        ),
      },
      async (toolArguments: unknown) => {
        try {
          const value = await config(client, tool.name, [toolArguments]);
          const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
          return { content: [{ type: "text" as const, text }], isError: false };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text" as const, text: message }], isError: true };
        }
      },
    );
  }
  if (said.skills) serveSkills(mcpServer, said.skills);
  const readSignedFile = served.run;
  if (!readSignedFile) return mcpServer;

  mcpServer.registerTool(
    "run",
    {
      title: "Run a script",
      description: [
        ...(said.failed ? [configFailedNote(said.failed)] : []),
        said.tools?.find((tool) => tool.name === "run")?.description || runDescription,
      ].join("\n\n"),
      inputSchema: fromJsonSchema(
        {
          type: "object",
          additionalProperties: false,
          required: ["script"],
          properties: {
            script: {
              type: "string",
              minLength: 1,
              description:
                "The text of an async function of one parameter, `itx`: `async (itx) => { const n = Number(await itx.kv.get('n')) || 0; await itx.kv.put('n', String(n + 1)); return n + 1; }`. It bakes in its own values (there are no arguments — write the whole script). Return a JSON-serializable value (undefined, functions and live handles do not cross the boundary).",
            },
            turn: {
              type: "string",
              pattern: "^/.*@[1-9][0-9]*$",
              description:
                "The event of the person's own words that this script acts on, `<context path>@<offset>`: for a coding session, the offset of the person's prompt on the session's own log (`/agents/claude/<session id>@63047`). Name it when the script passes those words on (a message to another agent, a card). The run fails unless that event holds the person's own words (their page wrote it for them, or the session's bridge wrote it with the mark that they typed it, `payload.memberTurn: true`: an agent's notice in the session has none); what the script writes then carries it as `source.onBehalfOf.turn`, so a reader finds the words with one read and asks nobody.",
            },
          },
        } as Parameters<typeof fromJsonSchema>[0],
        validator,
      ),
    },
    async (raw: unknown) => {
      const { script, turn } = raw as { script: string; turn?: string };
      const options = { ...(turn && { turn }), ...(session && { session }) };
      try {
        await ensureMcpRunContext(runPath);
        const value = await contextAt(runPath).invoke(
          ["itx", ["run", script, ...(turn || session ? [options] : [])]],
          [],
          caller,
        );
        const shown = await shownImages(
          value,
          (paths) => contextAt(runPath).invoke(["itx", ["run", listShownFiles(paths)]], [], caller),
          readSignedFile,
        );
        const json = JSON.stringify(shown.value) ?? "null";
        return {
          content: [{ type: "text" as const, text: json }, ...shown.images],
          isError: false,
          ...(!shown.namesImages && {
            structuredContent: { result: JSON.parse(json) as unknown },
          }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = errorCode(error);
        return {
          content: [{ type: "text" as const, text: code ? `${code}: ${message}` : message }],
          isError: true,
        };
      }
    },
  );

  return mcpServer;
}

function serveSkills(mcpServer: McpServer, catalog: SkillCatalog) {
  const { server } = mcpServer;
  server.registerCapabilities({
    resources: {},
    extensions: { [SKILLS_EXTENSION]: {} },
  } as Parameters<typeof server.registerCapabilities>[0]);
  server.setRequestHandler("resources/list", () => ({
    ...CACHEABLE,
    resources: catalog.resources,
  }));
  server.setRequestHandler("resources/templates/list", () => ({
    ...CACHEABLE,
    resourceTemplates: [],
  }));
  server.setRequestHandler("resources/read", (request) => {
    const contents = catalog.contents.get(request.params.uri);
    if (!contents) throw new ResourceNotFoundError(request.params.uri);
    return { ...CACHEABLE, contents: [contents] };
  });
  server.setRequestHandler("skills/list", { params: z.looseObject({}), result: AnyResult }, () => ({
    ...CACHEABLE,
    skills: catalog.skills,
    ...(catalog.leftOut.length > 0 && {
      _meta: { "com.iterate/skills-left-out": catalog.leftOut },
    }),
  }));
  server.setRequestHandler("skills/get", { params: UriParams, result: AnyResult }, (params) => {
    const skill = catalog.skills.find(({ uri }) => uri === params.uri);
    if (!skill) throw new ResourceNotFoundError(params.uri, `No skill is served at ${params.uri}`);
    return { ...CACHEABLE, skill };
  });
}

async function mcpResponse(request: Request, caller: Caller, served: Served) {
  const asked = await askedOf(request);
  const client: McpClient = {
    ...asked.client,
    person: caller.person,
    member: caller.principal || undefined,
  };
  const said: Said = {};
  const { config } = served;
  if (config) {
    const failed: string[] = [];
    const say = <T>(method: string, schema: z.ZodType<T>) =>
      askConfig(
        () => config(client, method, []),
        schema,
        `${served.name}.${method}`,
        (why) => failed.push(`${method}() ${why}`),
      );
    const tools = asked.tools && !(served.run && asked.callsRunAlone);
    const [instructions, toolList, files] = await Promise.all([
      asked.instructions ? say("instructions", ConfigInstructions) : undefined,
      tools || asked.instructions ? say("tools", ConfigTools) : undefined,
      asked.skills || asked.instructions ? say("skills", ConfigSkillFiles) : undefined,
    ]);
    said.instructions = instructions;
    said.tools = toolList;
    if (files) said.skills = await skillCatalog(files);
    if (served.run && failed.length > 0) said.failed = failed.sort();
  }
  const runPath = mcpRunContextPath(request, caller, client);
  const session = mcpSessionOf(request);
  return createMcpHandler(
    () => buildServer(caller, served, said, client, runPath, session),
    // "sse" sends the headers at once and a keep-alive every 15 seconds.
    { responseMode: "sse" },
  ).fetch(request);
}

const ClientInfo = z.looseObject({ name: z.string().max(256), version: z.string().max(64) });
const AskedMessage = z.looseObject({
  method: z.string(),
  params: z
    .looseObject({
      name: z.string().optional().catch(undefined),
      clientInfo: ClientInfo.optional().catch(undefined),
      _meta: z
        .looseObject({
          "io.modelcontextprotocol/clientInfo": ClientInfo.optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
});

async function askedOf(request: Request) {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const messages = [body].flat().flatMap((message) => {
    const parsed = AskedMessage.safeParse(message);
    return parsed.success ? [parsed.data] : [];
  });
  const methods = messages.map((message) => message.method);
  const ofTools = messages.filter((message) => message.method.startsWith("tools/"));
  const named = messages
    .map(
      (message) =>
        message.params?.clientInfo || message.params?._meta?.["io.modelcontextprotocol/clientInfo"],
    )
    .find(Boolean);
  return {
    client: named ? { name: named.name, version: named.version } : {},
    instructions: methods.some((method) => method === "initialize" || method === "server/discover"),
    tools: ofTools.length > 0,
    callsRunAlone:
      ofTools.length > 0 &&
      ofTools.every((message) => message.method === "tools/call" && message.params?.name === "run"),
    skills: methods.some(
      (method) => method.startsWith("skills/") || method.startsWith("resources/"),
    ),
  };
}
