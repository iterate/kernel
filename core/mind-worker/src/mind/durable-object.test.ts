// The mind's facet is told of each commit on the main of a repo directly under /repos
// (`commitLanded`, which the repo's facet calls before it writes the commit's fact on its own
// log), and writes `mind/publication-requested` on `/` only for a commit that asks for a
// publication. The facet runs here on node:sqlite storage, with `/`'s log in memory.
import { memoryStream, nodeSqliteDurableObjectStorage } from "iterate/stream/test-support";
import { expect, test, vi } from "vitest";
import { MindFacet } from "./durable-object.ts";

// Git holds no built platform modules (scripts/build.ts writes them), and a clean clone runs
// this test: nothing is loaded here.
vi.mock("../generated/platform-modules.js", () => ({ default: { modules: {}, imports: {} } }));

const published = (commits: Record<string, string>) => ({
  type: "events.iterate.com/mind/worker-updated",
  payload: {
    trigger: { path: "/repos/config", commitOid: commits["/repos/config"] },
    generation: 1,
    commits,
    modules: {},
  },
});

test("a commit of a repo that the mind's code does not load from writes nothing on /", async () => {
  const mind = mindWith(published({ "/repos/config": "c1", "/repos/stdlib": "s1" }));
  expect(await mind.told("/repos/kernel", "k1")).toEqual({ asked: false });
  expect(await mind.told("/repos/github.com/iterate/core", "g1")).toEqual({ asked: false });
  expect(mind.requests()).toEqual([]);
});

test("a commit of a repo of the published tree asks for a publication once, however often the repo tells of it", async () => {
  const mind = mindWith(published({ "/repos/config": "c1", "/repos/stdlib": "s1" }));
  expect(await mind.told("/repos/stdlib", "s2")).toEqual({ asked: true });
  // a repo whose own-path fact lost its answer tells again, under the same key
  expect(await mind.told("/repos/stdlib", "s2")).toEqual({ asked: true });
  expect(mind.requests()).toEqual([{ path: "/repos/stdlib", commitOid: "s2" }]);
  // the facet read the log through its own event: the commit is owed as that event's offset
  const { state } = await mind.facet.snapshot();
  expect(state.unpublishedCommits).toEqual([
    { path: "/repos/stdlib", commitOid: "s2", offset: mind.requestOffsets()[0] },
  ]);
});

test("a commit of a repo outside the tree does not ask while the root owes a publication: a root's state can hold commits that nothing settled", async () => {
  const mind = mindWith(published({ "/repos/config": "c1" }));
  // owed, and never settled here: this root has no `mind/configured`, so nothing publishes
  await mind.told("/repos/config", "c2");
  expect((await mind.facet.snapshot()).state.unpublishedCommits).toHaveLength(1);
  expect(await mind.told("/repos/words", "w1")).toEqual({ asked: false });
  expect(mind.requests().map((request) => request?.path)).toEqual(["/repos/config"]);
  // so nothing overtakes the config's commit: its own publication is not failed as superseded
  const { state } = await mind.facet.snapshot();
  expect(state.newestAsking).toMatchObject({ path: "/repos/config", commitOid: "c2" });
  expect(state.unpublishedCommits).toHaveLength(1);
});

test("before the first publication every repo's commit asks", async () => {
  const mind = mindWith();
  expect(await mind.told("/repos/kernel", "k1")).toEqual({ asked: true });
  expect(mind.requests()).toEqual([{ path: "/repos/kernel", commitOid: "k1" }]);
});

/** A mind's facet on a root whose log holds `events`. No `mind/configured`: nothing is published. */
function mindWith(...events: Parameters<ReturnType<typeof memoryStream>["stream"]["append"]>) {
  const root = memoryStream("/");
  const scope = {
    append: (...appended: Parameters<typeof root.stream.append>) => root.stream.append(...appended),
    readEvents: (after: number, limit: number) => root.stream.read(after, limit),
    processors: { claim: async () => {} },
    // the root's own row (`#matchOwnRow`)
    invoke: async () => undefined,
  };
  // The casts: the Durable Object state and the env, as far as the facet reads them.
  const facet = new MindFacet(
    {
      props: { iterateContextName: "/" },
      storage: nodeSqliteDurableObjectStorage(),
      exports: {},
    } as unknown as DurableObjectState,
    { ITX: { get: () => scope } } as never,
  );
  root.engines.push(facet as never);
  if (events.length) root.stream.append(...events);
  return {
    facet,
    told: (path: string, commitOid: string) =>
      facet.commitLanded({ path, commitOid, key: `repo/commit-completed:${path}:${commitOid}` }),
    requestOffsets: () =>
      root.events
        .filter((event) => event.type === "events.iterate.com/mind/publication-requested")
        .map((event) => event.offset),
    requests: () =>
      root.events
        .filter((event) => event.type === "events.iterate.com/mind/publication-requested")
        .map((event) => event.payload),
  };
}
