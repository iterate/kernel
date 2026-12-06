import { expect, test, vi } from "vitest";
import { identityHashOf, type IdentityRecord, type SignedRecord } from "./mind-identity.ts";
import {
  deadlineIn,
  identitiesAfterAccepted,
  identitiesAfterRefused,
  identityOfMind,
  identityStateOf,
  publishedMindOf,
  reservedPathOf,
  textWithin,
} from "./mind-identity-log.ts";
import { newIdentityLog } from "./test-support/identity-log.ts";

test("an accepted genesis opens the log of its mind id, and the record after it is folded into that log: the head, the position and the whole identity", async () => {
  const log = await newIdentityLog();
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const born = identitiesAfterAccepted({}, await acceptedOf(log.mind, log.genesis));
  // `toEqual`: one log, with exactly these fields, and the record as its text spells it
  expect(born).toEqual({
    [log.mind]: {
      head: log.mind,
      position: 1,
      current: JSON.parse(log.genesis.record),
      refused: null,
    },
  });
  expect(identitiesAfterAccepted(born!, await acceptedOf(log.mind, second))).toEqual({
    [log.mind]: {
      head: await identityHashOf(second.record),
      position: 2,
      current: JSON.parse(second.record),
      refused: null,
    },
  });
});

test("the logs of two mind ids stand side by side, and a record of either is folded whichever came last: a mind that has an id again that it had before", async () => {
  const [first, other] = [await newIdentityLog(), await newIdentityLog()];
  const second = await first.next(first.genesis, { alsoKnownAs: ["did:example:ada"] });
  // the first id's genesis, then the other id's genesis, then a further record of the first
  let identities = {};
  for (const [log, signed] of [
    [first, first.genesis],
    [other, other.genesis],
    [first, second],
  ] as const)
    identities = identitiesAfterAccepted(identities, await acceptedOf(log.mind, signed))!;
  expect(identities).toEqual({
    [first.mind]: {
      head: await identityHashOf(second.record),
      position: 2,
      current: JSON.parse(second.record),
      refused: null,
    },
    [other.mind]: {
      head: other.mind,
      position: 1,
      current: JSON.parse(other.genesis.record),
      refused: null,
    },
  });
  // the one reader of "this mind's identity": the log under a mind id, or null
  expect(identityOfMind(identities, first.mind)).toMatchObject({ position: 2 });
  expect(identityOfMind(identities, other.mind)).toMatchObject({ position: 1 });
  expect(identityOfMind(identities, "c".repeat(64))).toBeNull();
  // a name of every object is no mind id
  expect(identityOfMind(identities, "constructor")).toBeNull();
});

test("an accepted record that does not continue the log of its mind id is passed over", async () => {
  const log = await newIdentityLog();
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const third = await log.next(second, { alsoKnownAs: [] });
  const other = await newIdentityLog();
  const born = identitiesAfterAccepted({}, await acceptedOf(log.mind, log.genesis))!;
  const passedOver = [
    // a later record before the genesis
    identitiesAfterAccepted({}, await acceptedOf(log.mind, second)),
    // the third record while the head is the genesis
    identitiesAfterAccepted(born, await acceptedOf(log.mind, third)),
    // the genesis again: an event that the log holds already, appended once more
    identitiesAfterAccepted(born, await acceptedOf(log.mind, log.genesis)),
    // another mind's genesis under this mind's id, before this log and after its genesis
    identitiesAfterAccepted({}, await acceptedOf(log.mind, other.genesis)),
    identitiesAfterAccepted(born, await acceptedOf(log.mind, other.genesis)),
    // this mind's genesis, and its second record, in an event that names another mind
    identitiesAfterAccepted({}, await acceptedOf(other.mind, log.genesis)),
    identitiesAfterAccepted(born, await acceptedOf(other.mind, second)),
    // a later record under its own hash as the mind id: only a genesis opens a log
    identitiesAfterAccepted({}, await acceptedOf(await identityHashOf(second.record), second)),
    // a text that is no record
    identitiesAfterAccepted({}, { ...(await acceptedOf(log.mind, log.genesis)), record: "{}" }),
  ];
  expect(passedOver).toEqual(passedOver.map(() => undefined));
});

test("a refused record sets the latest refusal of its mind id's log, and leaves every head", async () => {
  const [log, other] = [await newIdentityLog(), await newIdentityLog()];
  let identities = identitiesAfterAccepted({}, await acceptedOf(log.mind, log.genesis))!;
  identities = identitiesAfterAccepted(identities, await acceptedOf(other.mind, other.genesis))!;
  const refusal = { mind: log.mind, reason: "not-next", message: "a sentence" };
  expect(identitiesAfterRefused(identities, refusal, 7)).toEqual({
    [log.mind]: { ...identities[log.mind], refused: { offset: 7, reason: "not-next" } },
    [other.mind]: identities[other.mind],
  });
  // a mind id with no log has no root key that could have signed the record
  expect(
    identitiesAfterRefused(identities, { ...refusal, mind: "b".repeat(64) }, 8),
  ).toBeUndefined();
});

test("a mind id's reduced log is narrowed to one of the check's two forms, or to none", async () => {
  const log = await newIdentityLog();
  // the cast: the genesis text is a record's
  const current = JSON.parse(log.genesis.record) as IdentityRecord;
  // before the genesis: a log with no head
  expect(identityStateOf({}, log.mind)).toEqual({
    expected: log.mind,
    head: null,
    position: 0,
    current: null,
  });
  const born = { head: log.mind, position: 1, current, refused: null };
  expect(identityStateOf({ [log.mind]: born }, log.mind)).toEqual({
    expected: log.mind,
    head: log.mind,
    position: 1,
    current,
  });
  // Every state that the check refuses is none here either: the genesis as the head at
  // another position than 1, and a head that is not the genesis at position 1.
  const second = JSON.parse((await log.next(log.genesis)).record) as IdentityRecord;
  const later = { head: "b".repeat(64), position: 2, current: second, refused: null };
  expect(identityStateOf({ [log.mind]: { ...born, position: 2 } }, log.mind)).toBeNull();
  expect(identityStateOf({ [log.mind]: { ...later, position: 1 } }, log.mind)).toBeNull();
  expect(identityStateOf({ [log.mind]: { ...later, current } }, log.mind)).toBeNull();
  expect(identityStateOf({ [log.mind]: later }, log.mind)).toMatchObject({ position: 2 });
  // and a text that is no mind id has no log to check a record against
  expect(identityStateOf({}, "iterate.example.com")).toBeNull();
});

test("a log in pages is read to its head, each page after the last record read", async () => {
  const hostname = "iterate.peer-two.example";
  const log = await newIdentityLog([hostname]);
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const third = await log.next(second, { alsoKnownAs: [] });
  const { asked, fetcher } = hostOf(log.mind, [log.genesis, second, third], 1);
  expect(await publishedMindOf(hostname, fetcher)).toMatchObject({
    head: await identityHashOf(third.record),
    position: 3,
  });
  expect(asked).toEqual([
    `https://${hostname}/.well-known/iterate manual`,
    `https://${hostname}/.well-known/iterate?after=${log.mind} manual`,
    `https://${hostname}/.well-known/iterate?after=${await identityHashOf(second.record)} manual`,
  ]);
});

test("a reader that holds a record already asks for the records after it, and takes only a log that continues it", async () => {
  const hostname = "iterate.peer-three.example";
  const log = await newIdentityLog([hostname]);
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const held = {
    expected: log.mind,
    head: log.mind,
    position: 1,
    // the cast: the genesis text is a record's
    current: JSON.parse(log.genesis.record) as IdentityRecord,
  };
  const { asked, fetcher } = hostOf(log.mind, [log.genesis, second]);
  expect(await publishedMindOf(hostname, fetcher, held)).toMatchObject({
    head: await identityHashOf(second.record),
    position: 2,
  });
  expect(asked).toEqual([`https://${hostname}/.well-known/iterate?after=${log.mind} manual`]);
  // another mind at the same hostname: its log is not the one that the reader holds
  const other = await newIdentityLog([hostname]);
  const moved = hostOf(other.mind, [other.genesis]);
  const elsewhere = { ...held, head: await identityHashOf(second.record), position: 2 };
  expect(
    await publishedMindOf(hostname, moved.fetcher, {
      ...elsewhere,
      // the cast: the second record's text is a record's
      current: JSON.parse(second.record) as IdentityRecord,
    }),
  ).toEqual({
    why: `https://${hostname}/.well-known/iterate?after=${elsewhere.head} is the log of another mind`,
  });
});

test("a state to read on from that is no state of a log is refused before anything is asked", async () => {
  const log = await newIdentityLog(["iterate.peer-ten.example"]);
  // the cast: the genesis text is a record's
  const current = JSON.parse(log.genesis.record) as IdentityRecord;
  const fetcher = vi.fn(async () => new Response("{}"));
  for (const from of [
    // the cast: a caller in JavaScript can hand over anything
    { expected: log.mind, head: "x/../../admin?", position: 1, current } as never,
    { expected: log.mind, head: log.mind, position: 4, current },
    { expected: log.mind, head: null, position: 0, current: null } as never,
  ])
    expect(await publishedMindOf("iterate.peer-ten.example", fetcher, from)).toEqual({
      why: "the state to read on from is no state of a log with a record",
    });
  expect(fetcher).not.toHaveBeenCalled();
});

test("a page that repeats the record that the reader has, or that is empty before the head it names, ends the read at once", async () => {
  const log = await newIdentityLog([
    "iterate.peer-twelve.example",
    "iterate.peer-thirteen.example",
  ]);
  const head = "f".repeat(64);
  const repeats = vi.fn(async () =>
    Response.json({ version: 1, mind: log.mind, head, records: [log.genesis] }),
  );
  expect(await publishedMindOf("iterate.peer-twelve.example", repeats)).toEqual({
    why: `https://iterate.peer-twelve.example/.well-known/iterate?after=${log.mind} repeats a record that the reader has`,
  });
  expect(repeats).toHaveBeenCalledTimes(2);
  const empties = vi.fn(async (request: Request) =>
    Response.json({
      version: 1,
      mind: log.mind,
      head,
      records: request.url.includes("after=") ? [] : [log.genesis],
    }),
  );
  expect(await publishedMindOf("iterate.peer-thirteen.example", empties)).toEqual({
    why: `https://iterate.peer-thirteen.example/.well-known/iterate?after=${log.mind} ends before the head that it names`,
  });
  expect(empties).toHaveBeenCalledTimes(2);
});

async function acceptedOf(mind: string, signed: SignedRecord) {
  return {
    mind,
    hash: await identityHashOf(signed.record),
    record: signed.record,
    signatures: signed.signatures,
    signedBy: [],
  };
}

/** A host that serves `records` as a mind's log, `perPage` records a page, and keeps what it
 *  was asked. */
function hostOf(mind: string, records: SignedRecord[], perPage = records.length) {
  const asked: string[] = [];
  const hashes = Promise.all(records.map(({ record }) => identityHashOf(record)));
  const fetcher = async (request: Request) => {
    asked.push(`${request.url} ${request.redirect}`);
    const after = new URL(request.url).searchParams.get("after");
    const from = after ? (await hashes).indexOf(after) + 1 : 0;
    return Response.json({
      version: 1,
      mind,
      head: (await hashes).at(-1) ?? null,
      records: records.slice(from, from + perPage),
    });
  };
  return { asked, fetcher };
}
