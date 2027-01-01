// A main module that the source does not hold is a refusal for the code, coded as the loader's own
// "publishes no module": a birth that meets it starts the facet at no later birth.
import { expect, test } from "vitest";
import { errorCode } from "../lib.ts";
import { resolveModules } from "./module-resolution.ts";

test("a main module the source does not hold is refused with INVALID_INPUT", async () => {
  const refused = await resolveModules(
    { "package.json": '{"main":"worker.js"}', "worker.js": "export class A {}" },
    {
      where: 'facet "doc"',
      mainModule: "apps/docs/processors/classes.ts",
      platform: {} as never,
      store: {} as never,
      fetch: (() => {
        throw new Error("no fetch");
      }) as never,
    },
  ).catch((error: unknown) => error);
  expect(errorCode(refused)).toBe("INVALID_INPUT");
  expect(String(refused)).toContain('no module "apps/docs/processors/classes.ts"');
});

test("Node-compatible packages use native builtins in transitive imports", async () => {
  const resolved = await resolveModules(
    {
      "package.json": JSON.stringify({
        main: "worker.ts",
        compatibilityFlags: ["nodejs_compat"],
        dependencies: { example: "1.0.0" },
      }),
      "worker.ts": 'export { verify } from "example";',
    },
    {
      where: "facet",
      platform: { modules: {}, imports: {} } as never,
      store: { get: async () => null, put: async () => {} },
      fetch: async (input) => {
        expect(new URL(String(input)).searchParams.get("target")).toBe("node");
        return new Response('export { verify } from "node:crypto";', {
          headers: { "content-type": "text/javascript" },
        });
      },
    },
  );
  expect(resolved.modules["node_modules/example.js"]).toContain("node:crypto");
});
