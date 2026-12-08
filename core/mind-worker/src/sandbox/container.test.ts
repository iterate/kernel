// What a port of the sandbox (./container.ts) gets of a caller's request, by either form of invoke.
import { expect, test } from "vitest";
import { SandboxContainer } from "./container.ts";

test("a port gets the same request from invoke's Request and from its url and init", async () => {
  const arrived: Request[] = [];
  const ctx = {
    id: { name: undefined },
    container: {
      running: true,
      setInactivityTimeout: async () => undefined,
      getTcpPort: () => ({
        fetch: async (request: Request) => (arrived.push(request), new Response("ok")),
      }),
    },
    storage: { get: async () => undefined, put: async () => undefined },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
  };
  const sandbox = new SandboxContainer(ctx as never, {} as never);
  const init = {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-iterate-visitor": "token", "x-app": "1" },
    body: '{"a":1}',
  };
  await sandbox.invoke([["getTcpPort", 3334], ["fetch", new Request("http://localhost/x", init)]]);
  await sandbox.invoke([["getTcpPort", 3334], ["fetch", "http://localhost/x", init]]);
  const seen = await Promise.all(
    arrived.map(async (request) => ({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    })),
  );
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0]).toEqual({
    url: "http://localhost/x",
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-app": "1",
      "x-forwarded-host": "localhost",
      "x-forwarded-proto": "http",
    },
    body: '{"a":1}',
  });
});
