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

/** `connectToCapnweb` built at the context `spelledOn`, called by a caller at `callerPath`: each
 *  request that left, and by which egress. */
async function capnwebFrom(spelledOn: string, callerPath: string) {
  const sent: { via: string; method: string; url: string; authorization: string | null }[] = [];
  const answer = () => new Response("refused", { status: 503 });
  const note = (via: string, request: Request) =>
    sent.push({ via, method: request.method, url: request.url, authorization: request.headers.get("authorization") });
  const itx = {
    fetch: async (request: Request) => (note("own fetch", request), answer()),
    cd: async (path: string) => ({
      invoke: async ([[verb, request]]: [[string, Request]]) => {
        expect(verb).toBe("fetch");
        note(`itx.cd(${path}).fetch`, request);
        return answer();
      },
    }),
  };
  const connections = { memoized: (_key: unknown, _held: boolean, make: () => unknown) => make() };
  const scope = { itx, path: spelledOn, caller: () => ({ path: callerPath }), connections };
  const connect = libraryRoots.connectToCapnweb.build(scope as never) as unknown as (
    url: string,
    options: object,
  ) => Promise<{ append(...args: unknown[]): Promise<unknown> }>;
  const remote = await connect("https://dash.example.com/meld", {
    transport: "batch",
    headers: { authorization: 'Bearer getSecret("/secrets/meld.iterate.example.com", { field: "accessToken" })' },
  });
  await expect(remote.append("/room", [])).rejects.toThrow(/503/);
  return sent;
}

test("connectToCapnweb spelled on another context sends through that context's fetch, with the caller's headers", async () => {
  const sent = await capnwebFrom("/", "/meld-proof/room");
  expect(sent).toEqual([
    {
      via: "itx.cd(/).fetch",
      method: "POST",
      url: "https://dash.example.com/meld",
      authorization: 'Bearer getSecret("/secrets/meld.iterate.example.com", { field: "accessToken" })',
    },
  ]);
});

test("connectToCapnweb on the caller's own context sends through its own fetch, as before", async () => {
  const sent = await capnwebFrom("/meld-proof/room", "/meld-proof/room");
  expect(sent.map((each) => each.via)).toEqual(["own fetch"]);
});

test("a connection kept for a caller at the context itself is not the one a caller from another context gets", async () => {
  const sent: string[] = [];
  const answer = () => new Response("refused", { status: 503 });
  const itx = {
    fetch: async () => (sent.push("own fetch"), answer()),
    cd: async (path: string) => ({
      invoke: async () => (sent.push(`itx.cd(${path}).fetch`), answer()),
    }),
  };
  // the context's table, as core/itx keeps it: one connection for each key, for every later caller
  const kept = new Map<string, unknown>();
  const connections = {
    memoized: (key: unknown, _held: boolean, make: () => unknown) => {
      const memoKey = JSON.stringify(key);
      if (!kept.has(memoKey)) kept.set(memoKey, make());
      return kept.get(memoKey);
    },
  };
  let callerPath = "/";
  const scope = { itx, path: "/", caller: () => ({ path: callerPath }), connections };
  const connect = libraryRoots.connectToCapnweb.build(scope as never) as unknown as (
    url: string,
    options: object,
  ) => Promise<{ append(...args: unknown[]): Promise<unknown> }>;
  const call = async (from: string) => {
    callerPath = from;
    const remote = await connect("https://dash.example.com/meld", { transport: "batch" });
    await expect(remote.append("/room", [])).rejects.toThrow(/503/);
  };
  await call("/");
  await call("/meld-proof/room");
  await call("/");
  await call("/meld-proof/other");
  expect(sent).toEqual(["own fetch", "itx.cd(/).fetch", "own fetch", "itx.cd(/).fetch"]);
  expect(kept.size).toBe(2);
});
