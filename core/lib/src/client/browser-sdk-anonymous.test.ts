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

test("an anonymous session that the mind ends as signed out gets a new token and dials again, once", async () => {
  type Listener = (ev?: unknown) => void;
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, Listener[]>();
    constructor(_url: string) {
      sockets.push(this);
    }
    addEventListener(type: string, fn: Listener) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    removeEventListener(type: string, fn: Listener) {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((one) => one !== fn));
    }
    send() {}
    close() {
      this.readyState = 3;
    }
    // the mind's end of the socket closes it
    endedByMind(code: number) {
      this.readyState = 3;
      for (const fn of this.listeners.get("close") ?? []) fn({ code, reason: "the sign-in for this session ended: authenticate again" });
    }
  }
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
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  const session = await iterate.anonymousSession(opts);
  await settled();
  expect([exchanges, sockets.length]).toEqual([1, 1]);

  sockets[0]!.endedByMind(1008);
  await settled();
  expect([exchanges, sockets.length]).toEqual([2, 2]);
  expect(session.controller.getState().state).not.toBe("auth-ended");
  // the same connection: what the page holds (its mind, its controller) is still the session's
  expect((await iterate.anonymousSession(opts)).controller).toBe(session.controller);

  // no good session came between: a second such end is the end, and the page is told
  sockets[1]!.endedByMind(1008);
  await settled();
  expect(sockets.length).toBe(2);
  expect(session.controller.getState().state).toBe("auth-ended");
  iterate.disconnect();
});
