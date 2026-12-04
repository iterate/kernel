// share-asker.test.ts — the K0 spike of a share's session, in workerd (./fixtures/share-asker.ts
// says what the Worker is; ./share-asker-cases.ts what is asked of it).
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { test } from "vitest";
import { shareAskerCases } from "./share-asker-cases.ts";
import { shareAskerModules } from "./share-asker-modules.ts";

test(
  "a share's thing appends, hands out a nested target and calls a page's callback 60 s later as its own session's person, beside another session of the same isolate",
  { timeout: 240_000 },
  async () => {
    const { worker, sdk, thing } = await shareAskerModules();
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "mind",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm" as const, contents: worker } },
            },
            env: {
              CONTEXTS: {
                type: "durable-object",
                worker: "mind",
                exportName: "IterateContextDurableObject",
              },
              CF_VERSION_METADATA: { type: "version-metadata" },
              LOADER: { type: "worker-loader" },
              SDK: { type: "text", value: sdk },
              THING: { type: "text", value: thing },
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
    try {
      const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
      await shareAskerCases(origin, { laterMs: 60_000, thing });
    } finally {
      await runtime.dispose();
    }
  },
);
