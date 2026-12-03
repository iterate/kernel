import { expect, test } from "vitest";
import type { ItxExpression } from "iterate/expression";
import { libraryRoots } from "./library.ts";

const AGENT = "/agents/a/b";

/** The collection root as the context at `origin` has it, and each call that reached the mind's facet. */
function rootAt(collection: "repos" | "workspaces" | "sandboxes", origin = AGENT) {
  const calls: ItxExpression[] = [];
  const context = {
    invoke: async (steps: ItxExpression) => {
      calls.push(steps);
      const [, , , verb] = steps;
      return { path: Array.isArray(verb) ? verb[1] : undefined };
    },
  };
  const itx = { builtins: { cd: async () => context } };
  const scope = { itx, caller: () => ({ path: origin }), path: origin };
  const root = libraryRoots[collection].build(scope as never);
  return { root, calls };
}

test.for(["repos", "workspaces", "sandboxes"] as const)(
  "an agent below / creates and deletes a mind-level entity of %s",
  async (collection) => {
    const { root, calls } = rootAt(collection);
    const path = `/${collection}/x`;
    expect(await root.create(path)).toEqual({ path });
    expect(await root.delete(path)).toEqual({ path });
    expect(calls).toEqual([
      ["facets", ["get", "mind"], [collection], ["create", path, { creator: AGENT }]],
      ["facets", ["get", "mind"], [collection], ["delete", path]],
    ]);
  },
);

test("a relative path still means the caller's own", async () => {
  const { root, calls } = rootAt("repos");
  await root.create("./notes");
  expect(calls.at(-1)?.at(-1)).toEqual(["create", `${AGENT}/notes`, { creator: AGENT }]);
});

test.for([AGENT, "/agents/a", "/"])(
  "a context creates neither itself nor its own ancestor: %s",
  async (path) => {
    const { root, calls } = rootAt("repos");
    await expect(root.create(path)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("neither itself nor its own ancestor"),
    });
    expect(calls).toEqual([]);
  },
);
