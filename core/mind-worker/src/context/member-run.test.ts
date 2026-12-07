import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const sdkEntry = fileURLToPath(new URL("../../../lib/src/sdk/loaded-worker.ts", import.meta.url).href);
const fixtureEntry = fileURLToPath(new URL("./fixtures/member-run.ts", import.meta.url).href);

const MEMBER = { actor: "user_owner", email: "owner@example.com" };
const NON_MEMBER_PERSON = { userId: "user_other", email: "other@example.com", name: "other", method: "email" };

async function boot() {
  const [fixture, sdk] = await Promise.all([
    build({
      entryPoints: [fixtureEntry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    }),
    build({
      entryPoints: [sdkEntry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      conditions: ["workerd"],
      target: "es2022",
      external: ["cloudflare:workers", "node:async_hooks"],
    }),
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
            modules: {
              "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            LOADER: { type: "worker-loader" },
            SDK: { type: "text", value: sdk.outputFiles[0]!.text },
            COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
            CF_VERSION_METADATA: { type: "version-metadata" },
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
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}

test(
  "kernel memberRun + memberRequest: refuses non-members and forged turns, runs member scripts with verified onBehalfOf.turn",
  { timeout: 60_000 },
  async () => {
    await using runtime = await boot();
    const turns = (await (await runtime.dispatchFetch("http://mind.example/setup")).json()) as {
      typed: string;
      unmarked: string;
      otherTurn: string;
    };

    // 1. Control-plane /mcp refuses anonymous and non-member with 401 before invoking config
    for (const headers of [
      {},
      { "x-itx-person": JSON.stringify(NON_MEMBER_PERSON) },
    ] as Record<string, string>[]) {
      const res = await runtime.dispatchFetch("http://mind.example/cp-run", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ script: "async () => 1" }),
      });
      expect(res.status).toBe(401);
    }
    expect(await (await runtime.dispatchFetch("http://mind.example/count")).json()).toEqual({
      configFetchCount: 0,
    });

    // 2. Mind-host /mcp gives non-member null getMemberItx and refuses direct memberRun with FORBIDDEN
    const nonMemberHost = await runtime.dispatchFetch("http://mind.example/host-run", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-itx-person": JSON.stringify(NON_MEMBER_PERSON),
      },
      body: JSON.stringify({ tryDirectRun: true, pathPrefix: "/mcp/runs", script: "async () => 1" }),
    });
    expect(nonMemberHost.status).toBe(403);
    expect(await nonMemberHost.json()).toMatchObject({
      ok: false,
      memberItxNull: true,
      error: expect.stringContaining("no verified member"),
    });

    // 3. Runs outside /mcp/runs/ (with or without inheritRoot) are FORBIDDEN and append no root rule
    const memberHeaders = {
      "content-type": "application/json",
      "x-itx-principal": JSON.stringify(MEMBER),
      "x-itx-grant": "grant_1",
    };
    for (const reqBody of [
      { script: "async () => 1", path: "/agents/x", inheritRoot: true },
      { script: "async () => 1", path: "/agents/x", inheritRoot: false },
      { script: "async () => 1", path: "/mcp/runs/../agents/x", inheritRoot: true },
      { script: "async () => 1", pathPrefix: "/agents", inheritRoot: true },
    ]) {
      const res = await runtime.dispatchFetch("http://mind.example/cp-run", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify(reqBody),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, code: "FORBIDDEN" });
    }
    const agentEvents = (await (
      await runtime.dispatchFetch("http://mind.example/events?path=/agents/x")
    ).json()) as { events: unknown[] };
    expect(agentEvents.events).toHaveLength(0);

    // 4. Forged turns are refused by the kernel BEFORE any script executes
    const forgedScript =
      'async (itx) => { await itx.cd("/forged").append({ type: "bad", payload: {} }); return "ran"; }';
    const forgedCases: [string, RegExp][] = [
      [turns.unmarked, /memberTurn/],
      [turns.otherTurn, /another person/],
      ["/agents/claude/s1@999", /no such event/],
      ["not-a-turn", /turn/],
    ];
    for (const [forgedTurn, pattern] of forgedCases) {
      const res = await runtime.dispatchFetch("http://mind.example/cp-run", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ script: forgedScript, pathPrefix: "/mcp/runs", turn: forgedTurn }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(pattern);
    }
    const forgedEvents = (await (
      await runtime.dispatchFetch("http://mind.example/events?path=/forged")
    ).json()) as { events: unknown[] };
    expect(forgedEvents.events).toHaveLength(0);

    // 5. Verified member run in /mcp/runs/ with valid turn + session succeeds and stamps source.onBehalfOf.turn
    const validRes = await runtime.dispatchFetch("http://mind.example/cp-run", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        script:
          'async (itx) => { await itx.cd("/notes").append({ type: "note/added", payload: { text: "ok" } }); return (await itx.whoami()).path; }',
        pathPrefix: "/mcp/runs",
        turn: turns.typed,
        session: "/agents/claude/s1",
      }),
    });
    const validBody = await validRes.json();
    expect({ status: validRes.status, body: validBody }).toEqual({
      status: 200,
      body: { ok: true, value: "/mcp/runs/user_owner" },
    });

    const noteEvents = (await (
      await runtime.dispatchFetch("http://mind.example/events?path=/notes")
    ).json()) as {
      events: { type: string; source: { onBehalfOf?: Record<string, unknown> } }[];
    };
    const note = noteEvents.events.find((e) => e.type === "note/added");
    expect(note?.source.onBehalfOf).toMatchObject({
      principal: MEMBER,
      grant: "grant_1",
      turn: turns.typed,
      session: "/agents/claude/s1",
    });
    expect(note?.source.onBehalfOf?.via).toBeUndefined();

    const runEvents = (await (
      await runtime.dispatchFetch("http://mind.example/events?path=/mcp/runs/user_owner")
    ).json()) as {
      events: { type: string; source: { platform?: boolean; principal?: unknown } }[];
    };
    const rootRule = runEvents.events.find(
      (e) => e.type === "events.iterate.com/itx/rewrite-rule-configured",
    );
    expect(rootRule?.source.platform).toBe(true);
    expect(rootRule?.source.principal).toBeUndefined();

    // 6. App-page member run keeps via.appPage scope
    const pageRes = await runtime.dispatchFetch("http://mind.example/host-run", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        script:
          'async (itx) => { await itx.cd("/notes").append({ type: "note/page", payload: {} }); return "ok"; }',
        pathPrefix: "/mcp/runs",
      }),
    });
    expect(pageRes.status).toBe(200);
    const pageNoteEvents = (await (
      await runtime.dispatchFetch("http://mind.example/events?path=/notes")
    ).json()) as {
      events: { type: string; source: { onBehalfOf?: Record<string, unknown> } }[];
    };
    expect(pageNoteEvents.events.find((e) => e.type === "note/page")?.source.onBehalfOf?.via).toEqual(
      { appPage: "app.example.com" },
    );
  },
);
