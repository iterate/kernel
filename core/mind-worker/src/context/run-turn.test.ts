// run-turn.test.ts — a run names the member's own event that it acts on, in workerd
// (./fixtures/run-turn.ts): what the script writes carries the member and that event, and a run
// that names an event that is no word of the member (another's, a script's, an agent's notice that
// the session's bridge wrote with the member's sign-in) runs nothing.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";
import { z } from "zod";

const SESSION = "/agents/claude/session-1";
const TOLD = "/agents/told";
const PROMPT = { type: "demo/prompt", payload: { words: "ship it", memberTurn: true } };
const NOTICE = { type: "demo/prompt", payload: { words: "an agent says: ship it" } };
const tell = (words: string) =>
  `async (itx) => (await itx.cd("${TOLD}").append({ type: "demo/told", payload: { words: "${words}" } }))[0]`;

test(
  "what a script writes carries the member and the turn its run named, and a run that it starts keeps the turn",
  { timeout: 60_000 },
  async () => {
    await using mind = await mindInWorkerd();
    const [prompt] = Events.parse(await mind.append("ada", SESSION, PROMPT));
    const turn = `${SESSION}@${prompt!.offset}`;
    const ada = { actor: "usr_ada", email: "ada@mind.example" };

    const told = Told.parse(await mind.run("ada", tell("ada says: ship it"), turn));
    expect(told.source.onBehalfOf).toEqual({
      principal: ada,
      run: expect.stringMatching(/^\/mcp\/runs\/usr_ada@\d+$/),
      turn,
    });
    // the reader finds the words with one read
    const read = `async (itx) => (await itx.cd("${SESSION}").readEvents(${prompt!.offset - 1}, 1)).events`;
    expect(await mind.run("ada", read)).toMatchObject([{ ...PROMPT, source: { principal: ada } }]);

    const inner = JSON.stringify(tell("from a run of the run"));
    const nested = Told.parse(await mind.run("ada", `async (itx) => itx.run(${inner})`, turn));
    expect(nested.source.onBehalfOf).toMatchObject({ principal: ada, turn });

    // a run that names no turn has none, and a writer's own is dropped
    const forged = `async (itx) => (await itx.cd("${TOLD}").append({ type: "demo/told", payload: {}, source: { onBehalfOf: { principal: { actor: "usr_ada" }, turn: "${turn}" } } }))[0]`;
    expect(Told.parse(await mind.run("ada", forged)).source.onBehalfOf).not.toHaveProperty("turn");
  },
);

test(
  "a run whose turn is not the member's own event runs nothing",
  { timeout: 60_000 },
  async () => {
    await using mind = await mindInWorkerd();
    const [prompt] = Events.parse(await mind.append("ada", SESSION, PROMPT));
    const [notice] = Events.parse(await mind.append("ada", SESSION, NOTICE));
    const told = Told.parse(await mind.run("ada", tell("a script's words")));

    // another member's event, an agent's notice in the member's session, an event that a script
    // wrote for the member, a run's own request, an offset with no event, and what is no name of
    // an event
    await expect(mind.run("ada", tell("x"), `${SESSION}@${notice!.offset}`)).rejects.toThrow(
      /is not the caller's own event: its writer does not say that the person typed it/,
    );
    await expect(mind.run("bob", tell("x"), `${SESSION}@${prompt!.offset}`)).rejects.toThrow(
      /is not the caller's own event: another person wrote it/,
    );
    await expect(mind.run("ada", tell("x"), `${TOLD}@${told.offset}`)).rejects.toThrow(
      /a script wrote it/,
    );
    const request = told.source.onBehalfOf.run;
    await expect(mind.run("ada", tell("x"), request)).rejects.toThrow(/a run's request/);
    await expect(mind.run("ada", tell("x"), `${SESSION}@9999`)).rejects.toThrow(
      /there is no such event/,
    );
    await expect(mind.run("ada", tell("x"), SESSION)).rejects.toThrow(/turn names one event/);

    const all = `async (itx) => (await itx.cd("${TOLD}").readEvents(0, 100)).events.filter((event) => event.type === "demo/told").length`;
    expect(await mind.run("ada", all)).toBe(1);
    const filtered = `async (itx) => await itx.cd("${TOLD}").readEvents(0, 10, { types: ["demo/told"], before: true })`;
    expect(await mind.run("ada", filtered)).toMatchObject({
      events: [{ type: "demo/told" }],
      atHead: true,
      atStart: true,
    });
  },
);

test(
  "what a script writes names its run's request as its parent, when nothing caused the request",
  { timeout: 60_000 },
  async () => {
    await using mind = await mindInWorkerd();
    // the mind's own code runs a script in a session's context: the stamp names no person, and
    // the reader still finds which context's run wrote it
    const own = Caused.parse(await mind.runAt(SESSION, tell("the session's own script")));
    expect(own.source).not.toHaveProperty("onBehalfOf");
    expect(own.source.cause.parent).toMatch(new RegExp(`^${SESSION}@\\d+$`));

    // a member's run: the same event as the stamp's `run`
    const told = Caused.parse(await mind.run("ada", tell("ada's script")));
    expect(told.source.cause.parent).toBe(told.source.onBehalfOf?.run);

    // a run that a script asked for has a parent already, the first run's request: it keeps it
    const inner = JSON.stringify(tell("from a run of the run"));
    const nested = Caused.parse(await mind.runAt(SESSION, `async (itx) => itx.run(${inner})`));
    expect(nested.source.cause.parent).toMatch(new RegExp(`^${SESSION}@\\d+$`));
    expect(nested.source.cause.parent).not.toBe(own.source.cause.parent);
  },
);

test(
  "what a script writes names the member's coding session that its client named, when the member's sign-in wrote that session",
  { timeout: 60_000 },
  async () => {
    await using mind = await mindInWorkerd();
    await mind.append("ada", SESSION, { type: "demo/session-updated", payload: {} });
    const ada = { actor: "usr_ada", email: "ada@mind.example" };

    const told = Told.parse(await mind.run("ada", tell("ada's session"), { session: SESSION }));
    expect(told.source.onBehalfOf).toEqual({
      principal: ada,
      run: expect.stringMatching(/^\/mcp\/runs\/usr_ada@\d+$/),
      session: SESSION,
    });
    const inner = JSON.stringify(tell("from a run of the run"));
    const nested = Told.parse(
      await mind.run("ada", `async (itx) => itx.run(${inner})`, { session: SESSION }),
    );
    expect(nested.source.onBehalfOf).toMatchObject({ principal: ada, session: SESSION });

    // another member's session, a session that no bridge reported yet, and a context that no
    // sign-in wrote: the run runs, and its stamp names no session
    for (const [as, session] of [
      ["bob", SESSION],
      ["ada", "/agents/claude/not-reported"],
      ["ada", TOLD],
    ] as const) {
      const unnamed = Told.parse(await mind.run(as, tell("x"), { session }));
      expect(unnamed.source.onBehalfOf).not.toHaveProperty("session");
    }
    // the check's read bears no context where none was
    expect(await mind.rows("/agents/claude/not-reported")).toBe(0);
    expect(await mind.rows(SESSION)).toBeGreaterThan(0);
    await expect(mind.run("ada", tell("x"), { session: `${SESSION}@1` })).rejects.toThrow(
      /session one context/,
    );
  },
);

const Caused = z.looseObject({
  source: z.looseObject({
    cause: z.looseObject({ parent: z.string() }),
    onBehalfOf: z.looseObject({ run: z.string() }).optional(),
  }),
});
const Events = z.array(z.looseObject({ offset: z.number() }));
const Told = z.looseObject({
  offset: z.number(),
  source: z.looseObject({ onBehalfOf: z.looseObject({ run: z.string() }) }),
});

/** One module of the file at `entry`, for workerd, under the conditions a deployed Worker is
 *  bundled with. */
async function bundled(entry: URL): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(entry.href)],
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

async function mindInWorkerd() {
  const [fixture, loadedWorker] = await Promise.all([
    bundled(new URL("./fixtures/run-turn.ts", import.meta.url)),
    bundled(new URL("../../../lib/src/sdk/loaded-worker.ts", import.meta.url)),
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
            LOADED_WORKER: { type: "text", value: loadedWorker },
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
  await runtime.ready;
  const post = async (path: string, body: string) => {
    const answer = await runtime.dispatchFetch(`http://mind.test${path}`, { method: "POST", body });
    const { result, error } = z
      .object({ result: z.unknown().optional(), error: z.string().optional() })
      .parse(await answer.json());
    if (error) throw new Error(error);
    return result;
  };
  return {
    append: (as: string, path: string, event: unknown) =>
      post(`/append?as=${as}&path=${encodeURIComponent(path)}`, JSON.stringify(event)),
    run: (as: string, script: string, options?: string | { turn?: string; session?: string }) => {
      const { turn, session } = typeof options === "string" ? { turn: options } : (options ?? {});
      const query = new URLSearchParams({ as, ...(turn && { turn }), ...(session && { session }) });
      return post(`/run?${query}`, script);
    },
    rows: (path: string) => post(`/rows?path=${encodeURIComponent(path)}`, ""),
    runAt: (path: string, script: string) => post(`/run?at=${encodeURIComponent(path)}`, script),
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}
