import { expect, test } from "vitest";

test("a page's later anonymousSession calls get the first one's connection, so what the first lent stays", async () => {
  const sockets: string[] = [];
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor(url: string) {
      sockets.push(url);
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  }
  // the facade is installed where there is a document, when the module loads
  Object.assign(globalThis, { document: {}, WebSocket: FakeSocket });
  await import("./browser-sdk.ts");
  const iterate = (globalThis as unknown as { iterate: any }).iterate;

  const memory = () => {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    };
  };
  let exchanges = 0;
  const opts = {
    controlPlaneOrigin: "https://iterate.example.com",
    locationObj: { origin: "https://example.com", href: "https://example.com/" },
    storage: memory(),
    sessionStore: memory(),
    // the mind answers a token for the browser id that the page sent
    fetchImpl: async (_url: string, init: { body: string }) => {
      exchanges += 1;
      const { browserId } = JSON.parse(init.body) as { browserId: string };
      return Response.json({
        access_token: `anonymous-${exchanges}`,
        expires_in: 3600,
        browserId,
        person: { userId: `anon:${browserId}`, email: "", name: "Visitor", method: "anonymous" },
      });
    },
  };

  const [first, second] = await Promise.all([iterate.anonymousSession(opts), iterate.anonymousSession(opts)]);
  const third = await iterate.anonymousSession(opts);
  expect(exchanges).toBe(1);
  expect(second.controller).toBe(first.controller);
  expect(third.controller).toBe(first.controller);
  expect(sockets.length).toBeLessThanOrEqual(1);

  // a session that ended (sign-out, disconnect) is not held on to
  iterate.disconnect();
  const fourth = await iterate.anonymousSession(opts);
  expect(fourth.controller).not.toBe(first.controller);
  iterate.disconnect();
});
