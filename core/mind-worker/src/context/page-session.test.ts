// page-session.test.ts — where a member's page session resolves its calls, in workerd
// (./fixtures/page-session.ts): `serveSession` with `stateless`, as a page's `/itx` has it. A root
// of the host's, and a row that names one, are walked in the session's own invocation, and the
// root context is asked nothing; a call into the context's own root goes to the context. Who asks,
// and what the context's rows refuse, are the same as in a session whose every call is an `invoke`
// on its context. A session of the API (`sessionContext`, held over Workers RPC) resolves its calls
// the same way.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

type Who = { path: string; actor?: string; via?: unknown };
type Event = { type: string; payload?: unknown; source?: unknown };
type Session = Disposable & {
  probe: { who(): Promise<Who> };
  alias: { who(): Promise<Who> };
  everywhere: { at(): Promise<string> };
  whoami(): Promise<{ path: string; principal?: { actor: string } }>;
  append(event: Event): Promise<unknown>;
  readEvents(): Promise<{ events: Event[] }>;
};

const member = { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" };
const who = { actor: "usr_aaaaabbbbbccccc", via: { appPage: "mind.example" } };
const rule = "events.iterate.com/itx/rewrite-rule-configured";

test(
  "a page's session resolves a root of the host's and a row to it with no call on the root context, and the context's own root at the context",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using page = await session(runtime, "/page");

    // an own call goes to the context, with the member's stamp
    await page.append({ type: rule, payload: { match: "itx.alias", target: "itx.probe" } });
    expect(await page.whoami()).toMatchObject({ path: "/", principal: { actor: who.actor } });
    expect((await page.readEvents()).events).toContainEqual(
      expect.objectContaining({
        type: rule,
        source: expect.objectContaining({ principal: member, via: who.via }),
      }),
    );
    const own = await asked(runtime);
    expect(own.some((call) => call.includes('"append"'))).toBe(true);

    // a root of the host's, and a row to it: the member asks, and the context is asked nothing
    expect(await page.probe.who()).toEqual({ path: "/", ...who });
    expect(await page.alias.who()).toEqual({ path: "/", ...who });
    // and a root that the host has at every context, which is the context's own root too
    expect(await page.everywhere.at()).toBe("/");
    expect(await asked(runtime)).toEqual(own);

    // the other way a session ends: the same answers, each resolved by the root context
    using context = await session(runtime, "/context");
    expect(await context.probe.who()).toEqual({ path: "/", ...who });
    expect(await context.alias.who()).toEqual({ path: "/", ...who });
    const after = await asked(runtime);
    expect(after.slice(own.length).filter((call) => /probe|alias/.test(call))).toHaveLength(2);
  },
);

test(
  "a row that masks a name refuses a page's session as it refuses a session at the context",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using page = await session(runtime, "/page");
    using context = await session(runtime, "/context");
    await page.append({ type: rule, payload: { match: "itx.probe", target: null } });
    const refusals = await Promise.all(
      [page, context].map((itx) =>
        itx.probe.who().then(
          () => "answered",
          (error: unknown) => String((error as Error).message),
        ),
      ),
    );
    expect(refusals[0]).not.toBe("answered");
    expect(refusals[0]).toBe(refusals[1]);
  },
);

test(
  "a session of the API resolves a root of the host's and a row to it with no call on the root context, and the context's own root at the context",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using api = await session(runtime, "/api");

    await api.append({ type: rule, payload: { match: "itx.alias", target: "itx.probe" } });
    expect(await api.whoami()).toMatchObject({ path: "/", principal: { actor: who.actor } });
    expect((await api.readEvents()).events).toContainEqual(
      expect.objectContaining({ type: rule, source: expect.objectContaining({ principal: member }) }),
    );
    const own = await asked(runtime);
    expect(own.some((call) => call.includes('"append"'))).toBe(true);

    expect(await api.probe.who()).toEqual({ path: "/", actor: who.actor });
    expect(await api.alias.who()).toEqual({ path: "/", actor: who.actor });
    expect(await asked(runtime)).toEqual(own);

    // a row that masks the name refuses the session as it refuses one at the context
    using context = await session(runtime, "/context");
    await api.append({ type: rule, payload: { match: "itx.probe", target: null } });
    const refusals = await Promise.all(
      [api, context].map((itx) =>
        itx.probe.who().then(
          () => "answered",
          (error: unknown) => String((error as Error).message),
        ),
      ),
    );
    expect(refusals[0]).not.toBe("answered");
    expect(refusals[0]).toBe(refusals[1]);
  },
);

/** Each call that the root context was asked to resolve. */
async function asked(runtime: Miniflare): Promise<string[]> {
  return (await (await runtime.dispatchFetch("http://mind.example/asked")).json()) as string[];
}

async function session(runtime: Miniflare, path: string): Promise<Session> {
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return newWebSocketRpcSession<Session>(`${origin}${path}`) as unknown as Session;
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/page-session.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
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
            MIND: { type: "worker", worker: "mind" },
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
