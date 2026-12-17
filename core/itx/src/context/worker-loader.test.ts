import { expect, test } from "vitest";
import { namedWorkerLoad } from "./worker-loader.ts";

const published = { identity: "alias", classes: ["Child"] };
const publication = {
  source: ["itx", ["produce"]],
  cacheKey: "published",
  mainModule: "entry/main.js",
  manifest: { generation: 1, modules: { "entry/room.js": published } },
};

test("only a vouched relative entry uses the publisher's cache path", () => {
  const named = { spec: publication, vouched: true };
  const load = (file: string) => namedWorkerLoad(named, file, "test", "Child");
  expect(load("room.js")).toMatchObject({
    moduleIdentity: "alias", publishedModule: "entry/room.js", generation: 1,
  });
  expect(load("entry/room.js").moduleIdentity).toBe("alias");
  expect(load("entry/room.js").publishedModule).toBeUndefined();
  expect(namedWorkerLoad({ ...named, vouched: false }, "room.js", "test")).toEqual({
    source: publication.source, cacheKey: publication.cacheKey,
  });
  expect(() => load("missing.js")).toThrow("publishes no module");
  expect(() => namedWorkerLoad(named, "room.js", "test", "Other")).toThrow("publishes no Durable Object class");
});

test("a direct manifest entry wins, including its class checks", () => {
  const spec = {
    ...publication,
    manifest: {
      generation: 2,
      modules: { ...publication.manifest.modules, "room.js": { identity: "direct", classes: ["Other"] } },
    },
  };
  const named = { spec, vouched: true };
  const exact = namedWorkerLoad(named, "room.js", "test", "Other");
  expect(exact.moduleIdentity).toBe("direct");
  expect(exact.publishedModule).toBeUndefined();
  expect(() => namedWorkerLoad(named, "room.js", "test", "Child")).toThrow("publishes no Durable Object class");
});
