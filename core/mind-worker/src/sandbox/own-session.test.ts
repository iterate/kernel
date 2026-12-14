// Which sandbox gets a session of its own (./own-session.ts), and what a live one does on a frame.
import { newWebSocketRpcSession, WebSocketPair } from "capnweb";
import type { IterateContextRpcTarget } from "core-itx";
import { expect, test, vi } from "vitest";
import {
  asksForOwnSession,
  egressFilterOf,
  ownSessionOf,
  ownSessionRoot,
  sessionWatch,
} from "./own-session.ts";

const CONTROL_PLANE_HOSTNAME = "iterate.example.com";
const API = "https://iterate.example.com/api";
const BOX = "/agents/ada/box";

/** What `rewriteRules.list()` answers at a sandbox whose links reach the mind's root: its own
 *  roots, and the root's built-in fetch. */
const unfiltered = [
  { match: "itx.append", target: "itx.builtins.append", context: BOX },
  { match: "itx", target: "itx.builtins.cd('/agents/ada')", context: BOX },
  { match: "itx.fetch", target: "itx.builtins.fetch", context: "/" },
];

test("asksForOwnSession admits only unauthenticated HTTPS /api requests to own control plane", () => {
  expect([
    asksForOwnSession(new Request(API), CONTROL_PLANE_HOSTNAME),
    asksForOwnSession(new Request(API, { headers: { upgrade: "websocket" } }), CONTROL_PLANE_HOSTNAME),
    asksForOwnSession(
      new Request(API, { headers: { authorization: 'Bearer getSecret("/secrets/iterate-mind")' } }),
      CONTROL_PLANE_HOSTNAME,
    ),
    asksForOwnSession(new Request(`${API}/webhooks/x`), CONTROL_PLANE_HOSTNAME),
    asksForOwnSession(new Request("https://iterate.other.com/api"), CONTROL_PLANE_HOSTNAME),
    asksForOwnSession(new Request("http://iterate.example.com/api"), CONTROL_PLANE_HOSTNAME),
  ]).toEqual([true, true, false, false, false, false]);
});

test("a sandbox's own /api root answers a raw liveness probe before and after authenticate", async () => {
  const pair = new WebSocketPair();
  const [socket, server] = [pair[0], pair[1]];
  server.accept();
  newWebSocketRpcSession(server as unknown as WebSocket, ownSessionRoot({} as IterateContextRpcTarget));
  socket.accept();
  const replies: unknown[] = [];
  socket.addEventListener("message", ({ data }) => void replies.push(JSON.parse(String(data))));
  for (const frame of [
    ["push", ["pipeline", 0, ["itxLivenessProbe"], []]],
    ["pull", 1],
    ["push", ["pipeline", 0, ["authenticate"], []]],
    ["push", ["pipeline", 0, ["itxLivenessProbe"], []]],
    ["pull", 3],
  ])
    socket.send(JSON.stringify(frame));
  await vi.waitFor(() => expect(replies).toEqual([["resolve", 1, true], ["resolve", 3, true]]));
  socket.close();
});

test("egressFilterOf admits unfiltered sandbox and refuses egress rules, jails, masks, bare null, and unreadable lists", () => {
  expect(egressFilterOf(unfiltered)).toBeNull();
  expect(
    egressFilterOf([
      { match: "itx.fetch", target: "itx.cd('/').workers.get(@).fetch", context: BOX },
      ...unfiltered.filter((row) => row.match !== "itx.fetch"),
    ]),
  ).toBe(`the mind filters what it sends (the rule for itx.fetch at ${BOX})`);
  const jail = "/jails/visitors/a";
  expect(
    egressFilterOf([
      { match: "itx", target: `itx.builtins.cd('${jail}')`, context: `${jail}/box` },
      { match: "itx.fetch", target: "itx.builtins.cd('/').config.jailFetch('visitors', @)", context: jail },
    ]),
  ).toBe(`the mind filters what it sends (the rule for itx.fetch at ${jail})`);
  expect(egressFilterOf([{ match: "itx.fetch", target: null, context: BOX }])).toMatch(/filters/);
  expect(egressFilterOf([{ match: "itx", target: null, context: BOX }])).toBe("itx.fetch is masked for it");
  expect(egressFilterOf([])).toBe("itx.fetch is masked for it");
  expect(egressFilterOf("FORBIDDEN")).toBe("its context's rules could not be read");
  expect(egressFilterOf([...unfiltered, { match: "itx.secrets", target: null, context: "/agents/ada" }])).toBe(
    "a context above it masks itx.secrets (at /agents/ada)",
  );
  expect(ownSessionOf(BOX)).toEqual({ path: BOX, caller: { principal: null, app: true } });
});

test("a rule that lands while a session lives ends it on the next frame that checks", async () => {
  const live = watched();
  live.clock.now = 4_000;
  expect(await live.onFrame()).toBeUndefined();
  expect(live).toMatchObject({ reads: 0 });
  // five seconds after the session opened the rules are read again, and nothing filters the sandbox
  live.clock.now = 5_000;
  expect(await live.onFrame()).toBeUndefined();
  expect(live).toMatchObject({ reads: 1 });
  // an owner's `start({ egress })`, or a jail above, lands now
  live.rows = [{ match: "itx.fetch", target: "itx.cd('/').workers.get(@).fetch", context: BOX }];
  live.clock.now = 9_000;
  expect(await live.onFrame()).toBeUndefined();
  live.clock.now = 10_000;
  const reason = `the mind filters what it sends (the rule for itx.fetch at ${BOX})`;
  expect(await live.onFrame()).toBe(`this sandbox's session ended: ${reason}`);
  expect(live).toMatchObject({ ended: [reason] });
});

test("rules that cannot be read end a live session, as they refuse one at its start", async () => {
  const now = { ms: 5_000 };
  const ended: string[] = [];
  const onFrame = sessionWatch({
    now: () => (now.ms += 5_000),
    used: async () => {},
    filter: () => Promise.reject(new Error("the context is overloaded")),
    ended: (reason) => void ended.push(reason),
  });
  expect(await onFrame()).toBe(
    "this sandbox's session ended: its context's rules could not be read (Error: the context is overloaded)",
  );
  expect(ended).toEqual([
    "its context's rules could not be read (Error: the context is overloaded)",
  ]);
});

/** A live session's watch over a clock, a container and a table that the test moves. */
function watched() {
  const live = {
    clock: { now: 0 },
    rows: unfiltered as unknown[],
    reads: 0,
    stamps: [] as number[],
    ended: [] as string[],
    onFrame: async (): Promise<string | undefined> => undefined,
  };
  live.onFrame = sessionWatch({
    now: () => live.clock.now,
    used: async () => void live.stamps.push(live.clock.now),
    filter: async () => {
      live.reads += 1;
      return egressFilterOf(live.rows);
    },
    ended: (reason) => void live.ended.push(reason),
  });
  return live;
}
