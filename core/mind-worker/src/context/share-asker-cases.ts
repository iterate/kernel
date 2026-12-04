// share-asker-cases.ts — what the K0 spike asks of a share's session, against the Worker of
// ./fixtures/share-asker.ts at `origin`: workerd (./share-asker.test.ts) or Cloudflare
// (../../scripts/share-asker-deployed.ts). Plain asserts, so that a script runs it too. It answers
// what it saw, for the card.
import assert from "node:assert/strict";
import { newWebSocketRpcSession } from "capnweb";

const ROOM = "/rooms/a";
const ALICE = { actor: "user_guest_alice", name: "Alice", kind: "guest" };
const BOB = { actor: "user_guest_bob", name: "Bob", kind: "guest" };
const asAlice = { principal: ALICE, grant: "share:shr_a" };
const asBob = { principal: BOB, grant: "share:shr_b" };

export async function shareAskerCases(
  origin: string,
  // `thing`: the text of ./fixtures/share-asker-thing.js, whose `Room` is the room's facet
  { laterMs, thing, key = "" }: { laterMs: number; thing: string; key?: string },
) {
  const member = session<Member>(`${origin}/member?key=${key}`);
  const room = member.cd(ROOM);
  const spec = {
    source: { "worker.js": thing },
    cacheKey: "room",
    className: "Room",
  };
  // the facet of the room, which its context keeps by its name from here on
  assert.equal(await room.facets.get("room", spec).hello(), "hi");

  const alice = session<Shared>(
    `${origin}/share?actor=${ALICE.actor}&name=Alice&share=shr_a&key=${key}`,
  );
  const bob = session<Shared>(`${origin}/share?actor=${BOB.actor}&name=Bob&share=shr_b&key=${key}`);
  const stamps = async (type: string) =>
    (await room.readEvents(0, 1000)).events
      .filter((event) => event.type === type)
      .map(({ payload, source }) => ({
        text: payload.text,
        onBehalfOf: source.onBehalfOf,
      }));

  // (i) THE THING APPENDS through the session's own handle: the person and the share
  await alice.append("one");
  assert.deepEqual(await stamps("demo/shared"), [{ text: "one", onBehalfOf: asAlice }]);

  // (ii) A NESTED TARGET, called with no call of the host around it: the same stamp, and
  // `onBehalfOf()` of the instance that the target closed over
  const nested = alice.nested();
  await nested.append("two");
  assert.deepEqual((await stamps("demo/shared"))[1], {
    text: "two",
    onBehalfOf: asAlice,
  });
  const told = await nested.told();
  assert.deepEqual(told.asker, asAlice);

  // (iii) A PAGE'S CALLBACK, called `laterMs` later, after other calls of both sessions; and
  // (iv) TWO SESSIONS ON ONE ISOLATE: Bob's calls inside Alice's wait are Bob's
  const called = Promise.withResolvers<Told & { afterMs: number }>();
  await alice.later((seen: Told & { afterMs: number }) => called.resolve(seen), laterMs);
  const during: Told[] = [];
  const until = Date.now() + laterMs - 2_000;
  for (let round = 0; Date.now() < until || round < 3; round++) {
    await bob.append(`bob ${round}`);
    during.push(await bob.told(), await bob.nested().told(), await alice.told());
    await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, laterMs / 4)));
  }
  const late = await called.promise;
  assert.ok(late.afterMs >= laterMs, `the callback came after ${late.afterMs} ms`);
  assert.deepEqual(late.asker, asAlice);
  const [ofBob, , ofAlice] = during;
  assert.deepEqual(ofBob!.asker, asBob);
  assert.notEqual(ofBob!.session, ofAlice!.session);
  for (const [index, seen] of during.entries())
    assert.deepEqual(seen.asker, index % 3 === 2 ? asAlice : asBob);
  const shared = await stamps("demo/shared");
  for (const { text, onBehalfOf } of shared)
    assert.deepEqual(onBehalfOf, String(text).startsWith("bob") ? asBob : asAlice);
  assert.equal(shared.at(-1)!.text, "before the callback");

  // (v) TWO HANDLES. A facet method that `forPerson` does not offer runs through the mind's
  // handle and is refused through the session's; a person method runs through the session's.
  assert.equal(await alice.wholeByMind("by the mind"), "the whole state");
  const refused = await alice.wholeBySession("by the session").then(
    () => "",
    (error: Error) => error.message,
  );
  assert.match(refused, /"whole" is not offered to a person/);
  const asked = await alice.sayBySession("hello");
  await alice.appendByMind("its own work");
  const report = {
    told,
    late,
    oneIsolate: {
      sessionsOpened: ofBob!.opened,
      alice: ofAlice!.session,
      bob: ofBob!.session,
    },
    rounds: during.length / 3,
    refused,
    personMethodIsTold: asked,
    stampOf: {
      wholeByMind: (await stamps("demo/whole"))[0]?.onBehalfOf ?? null,
      sayBySession: (await stamps("demo/said"))[0]?.onBehalfOf ?? null,
      appendByMind: (await stamps("demo/by-mind"))[0]?.onBehalfOf ?? null,
    },
  };
  assert.equal((await stamps("demo/whole")).length, 1);
  // The person method is told the person and the share, and what the facet then appends is theirs.
  const said = { ...asAlice, call: `${ROOM}#room.say` };
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), said);
  assert.deepEqual(report.stampOf.sayBySession, said);
  // THE MIND'S HANDLE NAMES NOBODY: what the thing does through it for a person's call has no
  // stamp, so a thing that wants one writes through the session's handle.
  assert.equal(report.stampOf.wholeByMind, null);
  assert.equal(report.stampOf.appendByMind, null);
  assert.equal(told.ofTheCall, null);
  return report;
}

type Told = {
  asker: unknown;
  ofTheCall: unknown;
  session: number;
  opened: number;
};
type Event = {
  type: string;
  payload: { text?: unknown };
  source: { onBehalfOf?: unknown };
};
type Member = {
  cd(path: string): Member;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  facets: { get(name: string, spec: unknown): { hello(): Promise<string> } };
};
type Shared = {
  told(): Promise<Told>;
  append(text: string): Promise<void>;
  nested(): { append(text: string): Promise<void>; told(): Promise<Told> };
  later(callback: (seen: Told & { afterMs: number }) => void, ms: number): Promise<void>;
  appendByMind(text: string): Promise<void>;
  wholeByMind(text: string): Promise<string>;
  wholeBySession(text: string): Promise<string>;
  sayBySession(text: string): Promise<unknown>;
};

function session<Main>(address: string): Main {
  return newWebSocketRpcSession<never>(new WebSocket(address)) as unknown as Main;
}
