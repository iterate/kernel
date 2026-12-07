import { env, WorkerEntrypoint } from "cloudflare:workers";
import { defineItxHost, DurableObjectNameCodec } from "core-itx";
import type { IterateContextDurableObject } from "core-itx";
import { z } from "zod";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  LOADER: WorkerLoader;
  SDK: string;
  COMPATIBILITY_DATE: string;
};
const bindings = () => env as unknown as Env;

const setSecrets: string[] = [];

const NESTED_SPEC = {
  source: {
    "worker.js": `export default ({ getItx }) => ({
      async setSecret(name) {
        using itx = getItx();
        return await itx.secrets.set(name);
      },
    });`,
  },
  cacheKey: "nested-v1",
};

const APP_SPEC = {
  source: {
    "worker.js": `const NESTED = ${JSON.stringify(NESTED_SPEC)};
    export default ({ getItx }) => ({
      async fetch(request) {
        using itx = getItx();
        const name = new URL(request.url).searchParams.get("name");
        return Response.json(await itx.secrets.set(name));
      },
      async setSecret(name) {
        using itx = getItx();
        return await itx.secrets.set(name);
      },
      async viaNested(name) {
        using itx = getItx();
        return await itx.workers.get(NESTED).setSecret(name);
      },
      async tryConfigPowers() {
        using itx = getItx();
        const prune = await itx.pruneSettledRuns().then(() => "ok", (e) => e.message);
        const asVisitor = await itx.workers
          .get(NESTED)
          .fetchAsVisitor(new Request("https://app.example/"))
          .then(() => "ok", (e) => e.message);
        const builtinRow = await itx
          .append({
            type: "events.iterate.com/itx/rewrite-rule-configured",
            payload: { match: ["itx", "bad"], target: ["itx", "builtins", "cd", "/"] },
          })
          .then(() => "ok", (e) => e.message);
        return { prune, asVisitor, builtinRow };
      },
    });`,
  },
  cacheKey: "app-v1",
};

const CONFIG_SPEC = {
  source: {
    "worker.js": `const APP = ${JSON.stringify(APP_SPEC)};
    export default ({ getItx }) => ({
      async setOwn(name) {
        using itx = getItx();
        return await itx.secrets.set(name);
      },
      async viaApp(name) {
        using itx = getItx();
        return await itx.workers.get(APP).setSecret(name);
      },
      async viaAppFetch(name) {
        using itx = getItx();
        const res = await itx.workers
          .get(APP)
          .fetch(new Request(\`https://app.example/?name=\${encodeURIComponent(name)}\`));
        return await res.json();
      },
      async viaNestedApp(name) {
        using itx = getItx();
        return await itx.workers.get(APP).viaNested(name);
      },
      async appTriesConfigPowers() {
        using itx = getItx();
        return await itx.workers.get(APP).tryConfigPowers();
      },
    });`,
  },
  cacheKey: "cfg-v1",
};

defineItxHost({
  firstPartyFacets: {},
  roots: {
    secrets: {
      description: "secrets root under exceptConfig",
      build: () => ({
        set: (name: string) => {
          setSecrets.push(name);
          return `set:${name}`;
        },
      }),
    },
  },
  acts: {
    verbRules: async () => [{ verb: "itx.secrets.set", exceptConfig: true }],
    ask: async () => ({
      state: "rejected",
      digest: "d",
      reason: "not this one",
      by: "a member",
      facts: [],
    }),
  },
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey, mainModule, invoke }) => {
      const files = z
        .record(z.string(), z.string())
        .parse(Array.isArray(source) ? await invoke(source as never) : source);
      const entry = mainModule ?? Object.keys(files)[0]!;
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
              ...files,
            },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

const run = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    const rootName = DurableObjectNameCodec.address("/").name;
    const root = this.env.CONTEXTS.getByName(rootName);

    if (pathname === "/setup") {
      await root.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              payload: {
                match: ["itx", "config"],
                target: ["itx", "builtins", "workers", ["get", CONFIG_SPEC]],
              },
            },
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              payload: {
                match: ["itx", "myApp"],
                target: ["itx", ["cd", "/"], "workers", ["get", APP_SPEC]],
              },
            },
          ],
        ],
        [],
        { principal: null, platform: true },
      );
      return Response.json({ ok: true });
    }

    if (pathname === "/run") {
      const mint = (
        this.ctx.exports as unknown as {
          ItxEntrypoint(options: { props: object }): {
            get(): {
              config: {
                setOwn(n: string): Promise<unknown>;
                viaApp(n: string): Promise<unknown>;
                viaAppFetch(n: string): Promise<unknown>;
                viaNestedApp(n: string): Promise<unknown>;
                appTriesConfigPowers(): Promise<unknown>;
              };
              myApp: { setSecret(n: string): Promise<unknown> };
              workers: { get(spec: unknown): { setSecret(n: string): Promise<unknown> } };
            };
          };
        }
      ).ItxEntrypoint;
      const agent = mint({ props: { iterateContextName: rootName } }).get();
      return Response.json({
        configOwn: await run(agent.config.setOwn("by-config")),
        configLoadedApp: await run(agent.config.viaApp("by-config-app")),
        configLoadedAppFetch: await run(agent.config.viaAppFetch("by-config-app-fetch")),
        agentThroughNameRow: await run(agent.myApp.setSecret("by-row-agent")),
        agentLoadedWorker: await run(agent.workers.get(APP_SPEC).setSecret("by-agent-loaded")),
        appLoadedNested: await run(agent.config.viaNestedApp("by-nested")),
        appConfigPowers: await run(agent.config.appTriesConfigPowers()),
        setSecrets,
      });
    }

    return new Response("not found", { status: 404 });
  }
}
