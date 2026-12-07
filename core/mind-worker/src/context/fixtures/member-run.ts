import { env } from "cloudflare:workers";
import { contextAt, defineItxHost, serveHostRequest } from "core-itx";
import type { IterateContextDurableObject } from "core-itx";
import { stampedCallerOf } from "iterate/principal";
import { z } from "zod";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  LOADER: WorkerLoader;
  SDK: string;
  COMPATIBILITY_DATE: string;
};
const bindings = () => env as unknown as Env;

let configFetchCount = 0;

const CONFIG_SPEC = {
  source: {
    "worker.js": `export default ({ getMemberItx, memberRun }) => ({
      async fetch(request) {
        const body = await request.json().catch(() => ({}));
        using memberItx = getMemberItx();
        const target = body.path !== undefined ? { path: body.path } : { pathPrefix: body.pathPrefix };
        const inheritRoot = body.inheritRoot ?? true;
        if (body.tryDirectRun) {
          try {
            const value = await memberRun({ script: body.script, ...target, inheritRoot });
            return Response.json({ ok: true, value });
          } catch (error) {
            return Response.json({ ok: false, memberItxNull: memberItx === null, code: error?.code, error: String(error?.message ?? error) }, { status: 403 });
          }
        }
        if (!memberItx) return new Response("Not a member\\n", { status: 403 });
        try {
          const value = await memberRun({
            script: body.script,
            ...target,
            ...(body.turn !== undefined && { turn: body.turn }),
            ...(body.session !== undefined && { session: body.session }),
            inheritRoot,
          });
          return Response.json({ ok: true, value });
        } catch (error) {
          const status = error?.code === "FORBIDDEN" ? 403 : 400;
          return Response.json({ ok: false, code: error?.code, error: String(error?.message ?? error) }, { status });
        }
      },
    });`,
  },
  cacheKey: "member-run-config-v1",
};

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "member-run-test-signing-secret",
  loadedCodeRequestHeaders: () => ({
    "x-iterate-control-plane-hostname": "iterate.example.com",
    "x-iterate-mind-zone": "example.com",
  }),
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey, mainModule, invoke }) => {
      const files = z
        .record(z.string(), z.string())
        .parse(Array.isArray(source) ? await invoke(source as never) : source);
      const entry = mainModule ?? (files["worker.js"] ? "worker.js" : Object.keys(files)[0]!);
      const loaderId = JSON.stringify([entry, cacheKey ?? JSON.stringify(files)]);
      return {
        loaderId,
        load: () =>
          bindings().LOADER.get(loaderId, () => ({
            compatibilityDate: bindings().COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "main.js",
            modules: {
              "main.js": `import { hosts } from "./sdk.js";\nimport * as code from "./${entry}";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n`,
              "sdk.js": bindings().SDK,
              ...Object.fromEntries(Object.entries(files).filter(([k]) => k.endsWith(".js"))),
            },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

const AS_PLATFORM = { principal: null, platform: true } as const;

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/setup") {
      await contextAt("/").invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              idempotencyKey: "config-rule",
              payload: {
                match: ["itx", "config"],
                target: ["itx", "builtins", "workers", ["get", CONFIG_SPEC]],
                description: "test config",
              },
            },
            {
              type: "events.iterate.com/itx/ingress-configured",
              idempotencyKey: "ingress-rule",
              payload: { target: ["itx", "config"] },
            },
          ],
        ],
        [],
        AS_PLATFORM,
      );
      const member = { actor: "user_owner", email: "owner@example.com" };
      const other = { actor: "user_other", email: "other@example.com" };
      const [typed] = (await contextAt("/agents/claude/s1").invoke(
        [
          "itx",
          "builtins",
          ["append", { type: "session/prompt", payload: { text: "go", memberTurn: true } }],
        ],
        [],
        { principal: member, grant: "grant_1" },
      )) as { offset: number }[];
      const [unmarked] = (await contextAt("/agents/claude/s1").invoke(
        ["itx", "builtins", ["append", { type: "session/notice", payload: { text: "bot" } }]],
        [],
        { principal: member, grant: "grant_1" },
      )) as { offset: number }[];
      const [otherTurn] = (await contextAt("/agents/claude/s1").invoke(
        [
          "itx",
          "builtins",
          ["append", { type: "session/prompt", payload: { text: "hi", memberTurn: true } }],
        ],
        [],
        { principal: other, grant: "grant_2" },
      )) as { offset: number }[];
      return Response.json({
        typed: `/agents/claude/s1@${typed!.offset}`,
        unmarked: `/agents/claude/s1@${unmarked!.offset}`,
        otherTurn: `/agents/claude/s1@${otherTurn!.offset}`,
      });
    }
    if (url.pathname === "/events") {
      const path = url.searchParams.get("path") || "/";
      const page = await contextAt(path).invoke(["itx", "builtins", ["readEvents", 0, 100]], [], AS_PLATFORM);
      return Response.json(page);
    }
    if (url.pathname === "/count") return Response.json({ configFetchCount });
    if (url.pathname === "/cp-run") {
      const caller = stampedCallerOf(request);
      if (caller.principal) configFetchCount += 1;
      const cpReq = new Request("https://iterate.example.com/run", {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });
      return serveHostRequest({ ctx, request: cpReq, caller, memberRequest: true });
    }
    if (url.pathname === "/host-run") {
      const caller = stampedCallerOf(request);
      const hostReq = new Request("https://app.example.com/run", {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });
      return serveHostRequest({ ctx, request: hostReq, caller });
    }
    return new Response("Not found\n", { status: 404 });
  },
};
