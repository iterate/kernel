import { expect, test } from "vitest";

test("a member's sign-in that the mind refuses is never sent again: the one more dial carries a fresh token", async () => {
  type Listener = (ev?: unknown) => void;
  const sockets: FakeSocket[] = [];
  let omitProtocol = false;
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    listeners = new Map<string, Listener[]>();
    readonly protocol: string;
    constructor(_url: string, protocol = "") {
      this.protocol = omitProtocol ? "" : protocol;
      sockets.push(this);
    }
    addEventListener(type: string, fn: Listener) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    removeEventListener(type: string, fn: Listener) {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((one) => one !== fn));
    }
    send(frame: string) {
      this.sent.push(frame);
    }
    close() {
      this.readyState = 3;
    }
    // the boundary refuses the token that the socket signed in with
    refused() {
      this.readyState = 3;
      for (const fn of this.listeners.get("close") ?? []) fn({ code: 1008, reason: "UNAUTHENTICATED" });
    }
  }
  const memory = () => {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    };
  };
  const cp = "https://iterate.example.com";
  const session = memory();
  // the tab's sign-in: a token that is still good by its time, and the refresh_token that renews it
  session.setItem(
    `iterate:api-token:${cp}`,
    JSON.stringify({ access_token: "tok_refused", refresh_token: "ref_1", client_id: "https://example.com", expires_at: Date.now() + 3_600_000, resource: `${cp}/api`, scope: "iterate" }),
  );
  const renewals: string[] = [];
  const fetchImpl = async (url: string, init: { body: URLSearchParams }) => {
    expect(url).toBe(`${cp}/oauth2/token`);
    renewals.push(new URLSearchParams(String(init.body)).get("refresh_token")!);
    return Response.json({ access_token: `tok_fresh_${renewals.length}`, refresh_token: "ref_2", expires_in: 3600 });
  };
  Object.assign(globalThis, { document: {}, WebSocket: FakeSocket, sessionStorage: session, localStorage: memory(), fetch: fetchImpl });
  await import("./browser-sdk.ts");
  const iterate = (globalThis as unknown as { iterate: any }).iterate;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  const signedInWith = (socket: FakeSocket) => socket.sent.join("").match(/tok_\w+/g);

  const entered = await iterate.enter({ controlPlaneOrigin: cp, autoSignIn: "never" });
  await settled();
  expect(entered.kind).toBe("member");
  expect(signedInWith(sockets[0]!)).toEqual(["tok_refused"]);

  sockets[0]!.refused();
  await settled();
  expect(renewals).toEqual(["ref_1"]);
  expect(sockets.length).toBe(2);
  expect(signedInWith(sockets[1]!)).toEqual(["tok_fresh_1"]);
  expect(entered.controller.getState().state).not.toBe("auth-ended");
  expect(sockets.map(s => s.protocol)).toEqual(["", ""]);
  iterate.disconnect();

  // A media page requests binary writes on the same authenticated socket.
  const media = await iterate.enter({ controlPlaneOrigin: cp, autoSignIn: "never", binaryWrites: true });
  await settled();
  expect(media.kind).toBe("member");
  expect(sockets).toHaveLength(3);
  expect(sockets[2]!.protocol).toBe("capnweb.writes.v1");
  expect(signedInWith(sockets[2]!)).toEqual(["tok_fresh_1"]);
  iterate.disconnect();

  // A missing subprotocol must never send a credential or retry as a text session.
  omitProtocol = true;
  const refused = await iterate.enter({ controlPlaneOrigin: cp, autoSignIn: "never", binaryWrites: true });
  await settled();
  expect(sockets[3]!.sent).toEqual([]);
  expect(sockets[3]!.readyState).toBe(3);
  expect(refused.controller.getState().state).not.toBe("auth-ended");
  expect(renewals).toEqual(["ref_1"]);
  iterate.disconnect();
});
