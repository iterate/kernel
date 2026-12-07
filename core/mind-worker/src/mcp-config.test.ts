import { expect, test, vi } from "vitest";
import { serveMcp, type McpConfigCall } from "./mcp.ts";

test("the mind's own server: the class describes run and adds to it; a class that fails leaves the defaults", async () => {
  const mind = (config: McpConfigCall | undefined, method: string, params?: unknown) =>
    serveMcp(
      post(method, params, {
        "x-itx-principal": JSON.stringify(member),
      }),
      () => Promise.reject(new Error("no file is read")),
      config,
    );
  // the stamp is the boundary's: without it this server answers 401, whatever the config says
  const unsigned = await serveMcp(
    post("tools/list"),
    () => Promise.reject(new Error("no")),
    guestbook(),
  );
  expect(unsigned).toMatchObject({ status: 401 });

  const defaults = await answerOf(await mind(undefined, "tools/list"));
  const [defaultRun] = (defaults.result || {}).tools as { name: string; description: string }[];
  expect(defaultRun).toMatchObject({ name: "run" });
  // the answers that are no array are named, so that a script does not chain on one
  for (const shape of ["`{ commitOid, paths }`", "`{ events, scannedThroughOffset, atHead }`"])
    expect(defaultRun!.description).toContain(shape);
  // a run's `itx` is its session's context under /mcp/runs, and a publication's outcome lands on
  // `/`: the recipe reads and waits there, and no bare `itx` reads a log in it
  expect(defaultRun!.description).toContain("const root = itx.cd('/')");
  expect(defaultRun!.description).toContain("root.waitForEvent(");
  expect(defaultRun!.description).not.toMatch(/\bitx\.(readEvents|waitForEvent)\(/);

  const calls: unknown[][] = [];
  const custom = classOf(
    {
      instructions: () => "Read the skills first.",
      tools: () => [{ name: "run", description: "Run, as this mind says." }, { name: "hello" }],
      hello: () => "hi",
    },
    calls,
  );
  expect((await answerOf(await mind(custom, "initialize", INIT))).result).toMatchObject({
    instructions: "Read the skills first.",
  });
  expect((await answerOf(await mind(custom, "tools/list"))).result?.tools).toEqual([
    expect.objectContaining({ name: "hello" }),
    expect.objectContaining({ name: "run", description: "Run, as this mind says." }),
  ]);

  // A CALL OF `run` ASKS THE CLASS NOTHING: the tool is the platform's, so a slow class holds no
  // run. A call of the class's own tool asks for its tools, and then calls the method.
  calls.length = 0;
  const ran = await answerOf(
    await mind(custom, "tools/call", { name: "run", arguments: { script: "async () => 1" } }),
  );
  expect(ran.result).toHaveProperty("content");
  expect(calls).toEqual([]);
  expect(
    (await answerOf(await mind(custom, "tools/call", { name: "hello", arguments: {} }))).result,
  ).toMatchObject({ content: [{ type: "text", text: "hi" }], isError: false });
  expect(calls.map(([, method]) => method)).toEqual(["tools", "hello"]);

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken = classOf({
    instructions: () => {
      throw new Error("the config broke");
    },
    tools: () => "no list",
    skills: () => new Promise(() => {}),
  });
  vi.useFakeTimers();
  const pending = mind(broken, "initialize", INIT);
  await vi.advanceTimersByTimeAsync(6000);
  vi.useRealTimers();
  const init = await answerOf(await pending);
  // the client is told what failed, before the default instructions
  const [note, defaultInstructions] = String(init.result?.instructions).split("\n\n");
  expect(note).toMatch(/^THIS MIND'S OWN MCP SETTINGS FAILED/);
  expect(note).toContain(
    "What failed: instructions() threw an error; skills() gave no answer in 5000 ms; tools() answered what the platform cannot use.",
  );
  expect(defaultInstructions).toMatch(/^One tool, `run/);
  expect(init.result?.capabilities).not.toHaveProperty("resources");
  // A LIST OF THE TOOLS THAT THE CLASS FAILED TO ANSWER has `run` alone, and its description
  // begins with the note: the instructions do not travel with a list
  const listed = ((await answerOf(await mind(broken, "tools/list"))).result || {}).tools;
  expect(listed).toEqual([
    expect.objectContaining({
      name: "run",
      description: expect.stringMatching(
        /^THIS MIND'S OWN MCP SETTINGS FAILED.* What failed: tools\(\) answered what the platform cannot use\. /,
      ),
    }),
  ]);
  expect(listed).toEqual([
    expect.objectContaining({ description: expect.stringContaining(defaultRun.description) }),
  ]);
  // THE ERROR'S OWN TEXT REACHES NO CLIENT: the config's code wrote it, perhaps from another
  // party's answer, and a client hands what it gets to a model
  expect(JSON.stringify([init, listed])).not.toContain("the config broke");
  // each failure is one log line: the initialize asked all three, the list its tools again
  expect(warn.mock.calls.map(([line]) => (line as { what: string }).what).sort()).toEqual([
    "iterate-mind.instructions",
    "iterate-mind.skills",
    "iterate-mind.tools",
    "iterate-mind.tools",
  ]);
  warn.mockRestore();
});

test("the mind's own server tells its client which part of the class failed", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const half = classOf({
    instructions: () => "Read the skills first.",
    skills: () => {
      throw new Error("no folder\n  /srv/config/skills");
    },
  });
  const own = await serveMcp(
    post("initialize", INIT, { "x-itx-principal": JSON.stringify(member) }),
    () => Promise.reject(new Error("no file is read")),
    half,
  ).then(answerOf);
  expect(own.result?.instructions).toMatch(
    /^THIS MIND'S OWN MCP SETTINGS FAILED.* What failed: skills\(\) threw an error\. .*\n\nRead the skills first\.$/,
  );
  expect(JSON.stringify(own)).not.toContain("/srv/config");
  const quiet = await serveMcp(
    post("initialize", INIT, { "x-itx-principal": JSON.stringify(member) }),
    () => Promise.reject(new Error("no file is read")),
    classOf({ instructions: () => "Read the skills first." }),
  ).then(answerOf);
  expect(quiet.result?.instructions).toBe("Read the skills first.");
  expect(warn.mock.calls.map(([line]) => (line as { what: string }).what)).toEqual([
    "iterate-mind.skills",
  ]);
  warn.mockRestore();
});

const SKILL_MD = "---\nname: tea\ndescription: Brew tea.\n---\n\n# Tea\n";
const member = { actor: "user_owner", email: "owner@example.com" };

/** A config's class, as `mcpCall` reaches it: a missing method answers undefined. */
const classOf =
  (
    methods: Record<string, (...args: never[]) => unknown>,
    calls: unknown[][] = [],
  ): McpConfigCall =>
  async (client, method, args) => {
    calls.push([client.name, method, ...args]);
    return Object.hasOwn(methods, method)
      ? (methods[method] as (...a: unknown[]) => unknown)(...args)
      : undefined;
  };

const guestbook = (calls?: unknown[][]) =>
  classOf(
    {
      instructions: () => "The guestbook.",
      tools: () => [
        {
          name: "add_entry",
          description: "Write an entry.",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
        { name: "tools", description: "no tool may have this name" },
      ],
      add_entry: ({ text }: { text: string }) => ({ added: text }),
      skills: () => ({ "tea/SKILL.md": SKILL_MD, "README.md": "in no skill" }),
    },
    calls,
  );

let id = 0;
/** One JSON-RPC call as an HTTP client sends it: a body of a known length. */
function post(method: string, params?: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
  return new Request("https://guestbook.example.org/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(new TextEncoder().encode(body).byteLength),
      ...headers,
    },
    body,
  });
}
/** The JSON-RPC answer of one call, out of the SDK's event stream. */
async function answerOf(response: Response) {
  const text = await response.text();
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length))
    .findLast((line) => line.includes('"jsonrpc"'));
  return JSON.parse(data || text) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
}
const INIT = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "codex-mcp-client", version: "1" },
};
