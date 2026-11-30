import { expect, test } from "vitest";
import { probedConfig, type ModuleIdentities } from "./publication.ts";

const FILES = {
  "package.json": JSON.stringify({ main: "config/worker.ts" }),
  "config/worker.ts": "export default class {}",
  "config/facets.ts": "export const n = 1;",
  "config/laptop-script.ts": "import 'node:child_process';",
};

function publisherOf(found: ModuleIdentities, classes: Record<string, string[]> = {}) {
  const steps: string[] = [];
  let probeResolvedAhead: Record<string, string> = {};
  let probeSource: Record<string, unknown> = {};
  const publisher: Parameters<typeof probedConfig>[1] = {
    resolution: async () => ({
      identitiesOf: async (modules) => {
        steps.push(`identities ${modules.join(" ")}`);
        return found;
      },
      keepProbeResolved: async (module, code) => {
        steps.push("probe resolved ahead");
        probeResolvedAhead = { [module]: code };
      },
      keepModules: async (...mainModules) => void steps.push(`keep ${mainModules.join(" ")}`),
      [Symbol.dispose]: () => void steps.push("disposed"),
    }),
    probe: async (files) => {
      steps.push("probe");
      probeSource = files;
      return {
        configEntrypoint: true,
        constructError: null,
        classes,
        missing: [],
      };
    },
  };
  return { publisher, steps, probe: () => ({ probeResolvedAhead, probeSource }) };
}

test("a publication asks for every module's identity in one call, leaves out a file that is no module, and resolves the probe's graph before the probe loads", async () => {
  const { publisher, steps, probe } = publisherOf({
    "config/worker.ts": { identity: "id:worker" },
    "config/facets.ts": { identity: "id:facets" },
    "config/laptop-script.ts": { error: "node:child_process is not a Worker's" },
  });
  const config = await probedConfig(FILES, publisher);
  expect(steps).toEqual([
    "identities config/facets.ts config/laptop-script.ts config/worker.ts",
    "probe resolved ahead",
    "probe",
    "keep config/worker.ts",
    "disposed",
  ]);
  expect(config.modules).toEqual({
    "config/worker.ts": { identity: "id:worker", classes: [] },
    "config/facets.ts": { identity: "id:facets", classes: [] },
  });
  // the probe's load reads the memo by its files: they are the files resolved ahead, in one order
  const { probeResolvedAhead, probeSource } = probe();
  expect(JSON.stringify(probeSource)).toBe(JSON.stringify({ ...FILES, ...probeResolvedAhead }));
  expect(Object.values(probeResolvedAhead)[0]).not.toContain("laptop-script");
});

test("an entry that does not resolve refuses the commit with the resolution's own words, and keeps nothing", async () => {
  const { publisher, steps } = publisherOf({
    "config/worker.ts": { error: "the mind's config/worker.ts: ./gone is not a file" },
  });
  await expect(probedConfig(FILES, publisher)).rejects.toThrow(
    "the mind's config/worker.ts: ./gone is not a file",
  );
  expect(steps.slice(1)).toEqual(["disposed"]);
});

test("the graph of each module that a facet's class lives in is kept ahead too, after the entry's, and of no other module", async () => {
  const { publisher, steps } = publisherOf(
    {
      "config/worker.ts": { identity: "id:worker" },
      "config/facets.ts": { identity: "id:facets" },
      "config/laptop-script.ts": { identity: "id:script" },
    },
    {
      "config/worker.ts": ["Main"],
      "config/facets.ts": ["Counter"],
      "config/laptop-script.ts": [],
    },
  );
  await probedConfig(FILES, publisher);
  expect(steps.slice(3)).toEqual(["keep config/worker.ts", "keep config/facets.ts", "disposed"]);
});
