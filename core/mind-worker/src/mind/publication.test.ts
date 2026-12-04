import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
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

test("a module that throws at load is published with no class and with what it threw, and the others keep their classes", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { publisher, steps } = publisherOf({
    "config/worker.ts": { identity: "id:worker" },
    "config/facets.ts": { identity: "id:facets" },
    "config/broken.ts": { identity: "id:broken" },
  });
  // the probe's own code runs, over modules that load as these do
  class Facet extends RpcTarget {}
  publisher.probe = async (files) =>
    await probeRun(String(files[".iterate-publication-probe.js"]), {
      "./config/worker.ts": () => ({ default: class extends RpcTarget {} }),
      "./config/facets.ts": () => ({ Facet }),
      "./config/broken.ts": () => {
        throw new ReferenceError(`process is not defined${"!".repeat(600)}`);
      },
    });
  const config = await probedConfig(
    { ...FILES, "config/broken.ts": "process.env.HOME;", "config/laptop-script.ts": "" },
    publisher,
  );
  const loadError = `ReferenceError: process is not defined${"!".repeat(600)}`.slice(0, 500);
  expect(config.modules).toEqual({
    "config/worker.ts": { identity: "id:worker", classes: ["default"] },
    "config/facets.ts": { identity: "id:facets", classes: ["Facet"] },
    "config/broken.ts": { identity: "id:broken", classes: [], loadError },
  });
  // only a module with a class has its files kept for a facet's load
  expect(steps.filter((step) => step.startsWith("keep"))).toEqual([
    "keep config/worker.ts",
    "keep config/facets.ts",
  ]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      event: "mind.module-threw-at-load",
      module: "config/broken.ts",
      error: loadError,
    }),
  );
});

test("the probe refuses a default export in a form from before capabilities, and lists no DurableObject as a facet's class", async () => {
  const { publisher } = publisherOf({ "config/worker.ts": { identity: "id:worker" } });
  class Facet extends RpcTarget {}
  class OldFacet extends DurableObject {}
  for (const entry of [class extends WorkerEntrypoint {}, class extends DurableObject {}, { fetch() {} }]) {
    publisher.probe = async (files) =>
      await probeRun(String(files[".iterate-publication-probe.js"]), {
        "./config/worker.ts": () => ({ default: entry, Facet, OldFacet }),
      });
    await expect(probedConfig({ ...FILES, "config/facets.ts": "", "config/laptop-script.ts": "" }, publisher)).rejects.toThrow(
      "config/worker.ts's default export is not an RpcTarget class or a function of its capabilities (iterate/sdk): every context's events are delivered to its processEvent. Write: export default class extends RpcTarget { constructor(caps) { super(); … } }, or export default (caps) =>",
    );
  }
  publisher.probe = async (files) =>
    await probeRun(String(files[".iterate-publication-probe.js"]), {
      "./config/worker.ts": () => ({ default: () => ({ fetch() {}, processEvent() {} }), Facet, OldFacet }),
    });
  const config = await probedConfig({ ...FILES, "config/facets.ts": "", "config/laptop-script.ts": "" }, publisher);
  expect(config.modules).toEqual({
    "config/worker.ts": { identity: "id:worker", classes: ["Facet"] },
  });
});

/** Runs the probe module's source where no module loader is: its static imports are given, and
 *  each module of the mind loads as `modules` says. */
async function probeRun(source: string, modules: Record<string, () => object>): Promise<unknown> {
  const body = source
    .replace(/^import \{ ([^}]+) \} from "cloudflare:workers";$/m, "const { $1 } = workers;")
    .replace(/^import \* as main from (".+");$/m, "const main = load($1);")
    .replaceAll("await import(", "load(")
    .replace("export default ", "return ");
  expect(body).not.toMatch(/^import |\bimport\(/m);
  const probeOf = new Function("workers", "load", body)(
    { DurableObject, RpcTarget, WorkerEntrypoint },
    (module: string) => modules[module]!(),
  );
  return await probeOf({ getItx() {}, fetch() {}, waitUntil() {} }).probe();
}
