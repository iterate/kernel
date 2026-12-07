// The intake of a signed identity record, the delivery of each accepted record to the mind's own
// log, and the log that the mind publishes, on the Worker's own tables in SQLite. Every record
// here is truly signed, so the check is the real one. The boundary's delivery is the boundary's
// own code, and `/` is a log with the stream's rule for keys and the contract's own fold.
import { identityHashOf } from "iterate/mind-identity";
import {
  identitiesAfterAccepted,
  identitiesAfterRefused,
  identityOfMind,
  IdentityRecordAccepted,
  IdentityRecordRefused,
  publishedMindOf,
} from "iterate/mind-identity-log";
import type { StreamEventInput } from "iterate/stream/processor";
import { memoryStream } from "iterate/stream/test-support";
import { expect, test, vi } from "vitest";
import { identityIntakeAnswer } from "../../boundary-worker/src/identity-delivery.ts";
import { newIdentityLog, newRootKey } from "../../lib/src/test-support/identity-log.ts";
import type { Env } from "./env.ts";
import { authResponse } from "./http.ts";
import {
  identityFactsDelivered,
  identityFactsToDeliver,
  identityIntakeResponse,
  identityLogResponse,
  identityOf,
} from "./identity.ts";
import { sqliteStack } from "./test-support/index.ts";

const MIND_HOSTNAME = "iterate.example.com";
const LOG_URL = `https://${MIND_HOSTNAME}/.well-known/iterate`;

test("a genesis and the record after it are accepted, and with a mind that can be reached each is in the mind's own log when its 200 goes out", async () => {
  const stack = await mindWithStack();
  const { log, env, root } = stack;
  expect(await identityOf(env)).toEqual({
    expected: log.mind,
    head: null,
    position: 0,
    current: null,
  });
  expect(await sent(stack, log.genesis)).toEqual({
    status: 200,
    body: { answer: "accepted", mind: log.mind, hash: log.mind, position: 1 },
  });
  // `toEqual`: exactly one event, with exactly this key and payload
  expect(
    root.events.map(({ type, idempotencyKey, payload }) => ({ type, idempotencyKey, payload })),
  ).toEqual([
    {
      type: "events.iterate.com/mind/identity-record-accepted",
      idempotencyKey: `mind/identity-record:${log.mind}`,
      payload: {
        mind: log.mind,
        hash: log.mind,
        record: log.genesis.record,
        signatures: log.genesis.signatures,
        signedBy: [{ key: log.root.id, label: "laptop", algorithm: "ML-DSA-65", signs: "raw" }],
      },
    },
  ]);
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const hash = await identityHashOf(second.record);
  expect(await sent(stack, second)).toEqual({
    status: 200,
    body: { answer: "accepted", mind: log.mind, hash, position: 2 },
  });
  expect(await identityOf(env)).toEqual({
    expected: log.mind,
    head: hash,
    position: 2,
    current: JSON.parse(second.record),
  });
  expect(foldedBy(stack)).toMatchObject({ head: hash, position: 2 });
  expect(await identityFactsToDeliver(env)).toEqual([]);
  expect(rowsIn(stack, "identity_records where delivered_at is not null")).toBe(2);
});

test("a record that a current root key signed and that does not continue the log is refused with one event, which is delivered as it first came until it is stored", async () => {
  const stack = await mindWithStack();
  const { log, root } = stack;
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  await sent(stack, log.genesis);
  await sent(stack, second);
  // a second record after the genesis, which the root key signed too
  const fork = await log.next(log.genesis, { alsoKnownAs: ["did:example:grace"] });
  const hash = await identityHashOf(fork.record);
  const refusal = {
    status: 409,
    body: {
      answer: "refused",
      reason: "not-next",
      message: "The record's `prev` is not the hash of the last accepted record.",
    },
  };
  // the refusal's own append fails: the answer is the refusal, and the event is still owed
  expect(await sent(stack, fork, { append: "fails" })).toEqual(refusal);
  expect(root.events).toHaveLength(2);
  // The same record again, with another signature beside the true one: the event that is
  // delivered now is the one of the request that was refused.
  const other = { key: "A".repeat(43), sig: "AAAA" };
  expect(await sent(stack, { ...fork, signatures: [...fork.signatures, other] })).toEqual(refusal);
  expect(
    root.events
      .slice(2)
      .map(({ type, idempotencyKey, payload }) => ({ type, idempotencyKey, payload })),
  ).toEqual([
    {
      type: "events.iterate.com/mind/identity-record-refused",
      idempotencyKey: `mind/identity-record-refused:${hash}`,
      payload: {
        hash,
        mind: log.mind,
        reason: "not-next",
        message: refusal.body.message,
        record: fork.record,
        signatures: fork.signatures,
      },
    },
  ]);
  expect(foldedBy(stack)).toMatchObject({ position: 2, refused: { reason: "not-next" } });
  // sent again as it was: the same answer, and no second event
  expect(await sent(stack, fork)).toEqual(refusal);
  expect(root.events).toHaveLength(3);
  expect(rowsIn(stack, "identity_refusals")).toBe(1);
  expect(rowsIn(stack, "identity_records")).toBe(2);
});

test("a record that no current root key signed is an HTTP error and no event: a stranger writes nothing into the mind", async () => {
  const stack = await mindWithStack();
  const { log, root } = stack;
  const stranger = await newIdentityLog([MIND_HOSTNAME]);
  // before the genesis: another mind's genesis
  expect(await sent(stack, stranger.genesis)).toMatchObject({
    status: 400,
    body: { answer: "refused", reason: "wrong-genesis" },
  });
  await sent(stack, log.genesis);
  const refusedAll = [
    // the next record, signed by a key that is no root key of the mind
    [await log.next(log.genesis, {}, [await newRootKey("stranger")]), "unknown-signer"],
    // the mind's own root key's signature of another record
    [
      {
        record: (await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] })).record,
        signatures: log.genesis.signatures,
      },
      "bad-signature",
    ],
    ["{", "not-a-signed-record"],
    [{ record: log.genesis.record }, "not-a-signed-record"],
    [{ record: "x".repeat(300 * 1024), signatures: log.genesis.signatures }, "not-a-signed-record"],
    // The body is bounded before it is parsed: the genesis that was accepted, which would be
    // known, with spaces after it up to more than the intake reads.
    [JSON.stringify(log.genesis) + " ".repeat(256 * 1024), "not-a-signed-record"],
  ] as const;
  for (const [body, reason] of refusedAll)
    expect(await sent(stack, body), reason).toMatchObject({
      status: 400,
      body: { answer: "refused", reason },
    });
  expect(root.events).toHaveLength(1);
  expect(rowsIn(stack, "identity_refusals")).toBe(0);
  expect(rowsIn(stack, "identity_records")).toBe(1);
});

test("of two records that pass the check against the same head, one is written, and the other is refused as not the next", async () => {
  const stack = await mindWithStack();
  const { log, env } = stack;
  await sent(stack, log.genesis);
  const [ada, grace] = await Promise.all(
    ["did:example:ada", "did:example:grace"].map((name) =>
      log.next(log.genesis, { alsoKnownAs: [name] }),
    ),
  );
  const racing = { ...stack, env: writesTogether(env) };
  const answers = await Promise.all([sent(racing, ada), sent(racing, grace)]);
  expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 409]);
  expect(rowsIn(stack, "identity_records")).toBe(2);
  // the loser is a record that the current root key signed: it is refused with its one event
  expect(answers.find(({ status }) => status === 409)).toMatchObject({
    body: { answer: "refused", reason: "not-next" },
  });
  expect(foldedBy(stack)).toMatchObject({ position: 2, refused: { reason: "not-next" } });
  expect(await identityOf(env)).toMatchObject({ position: 2 });
});

test("the table itself refuses a second record at a place, a second record after a record, and a genesis that is not the first", async () => {
  const stack = await mindWithStack();
  const insert = (row: { hash: string; mind: string; prev: string | null; position: number }) =>
    stack.db
      .prepare(
        `insert into identity_records
           (hash, mind, prev, position, record, signatures, signed_by, page_bytes, accepted_at)
         values (?, ?, ?, ?, '{}', '[]', '[]', 1, 0)`,
      )
      .run(row.hash, row.mind, row.prev, row.position);
  insert({ hash: "m", mind: "m", prev: null, position: 1 });
  insert({ hash: "b", mind: "m", prev: "m", position: 2 });
  for (const row of [
    // a second genesis of the mind, which `unique (mind, prev)` alone lets through: null is
    // never equal to null
    { hash: "m2", mind: "m", prev: null, position: 1 },
    { hash: "c", mind: "m", prev: "x", position: 2 },
    { hash: "c", mind: "m", prev: "m", position: 3 },
    // a genesis whose hash is not the mind id, at a later position, or with a record before it
    { hash: "g", mind: "n", prev: null, position: 1 },
    { hash: "n", mind: "n", prev: null, position: 2 },
    { hash: "n", mind: "n", prev: "m", position: 1 },
    { hash: "z", mind: "m", prev: "b", position: 0 },
  ])
    expect(() => insert(row), JSON.stringify(row)).toThrow(/constraint failed/);
  expect(rowsIn(stack, "identity_records")).toBe(2);
});

test("the log is published oldest first, from the record after `after`, before the genesis with no record, and never for a cache to keep", async () => {
  const stack = await mindWithStack();
  const { log, env } = stack;
  expect(await logAt(env, MIND_HOSTNAME)).toEqual({
    status: 200,
    cache: "no-store",
    body: { version: 1, mind: log.mind, head: null, records: [] },
  });
  const second = await log.next(log.genesis, { alsoKnownAs: ["did:example:ada"] });
  const third = await log.next(second, { alsoKnownAs: [] });
  for (const signed of [log.genesis, second, third]) await sent(stack, signed);
  const head = await identityHashOf(third.record);
  expect(await logAt(env, MIND_HOSTNAME)).toEqual({
    status: 200,
    cache: "no-store",
    body: { version: 1, mind: log.mind, head, records: [log.genesis, second, third] },
  });
  expect(await logAt(env, MIND_HOSTNAME, log.mind)).toMatchObject({
    body: { head, records: [second, third] },
  });
  expect(await logAt(env, MIND_HOSTNAME, head)).toMatchObject({ body: { head, records: [] } });
  // a well-formed hash that is no record of the log, and what is no hash at all
  expect(await logAt(env, MIND_HOSTNAME, "f".repeat(64))).toMatchObject({ status: 404 });
  for (const after of ["", "x", "F".repeat(64), `${log.mind}'`])
    expect(await logAt(env, MIND_HOSTNAME, after), after).toMatchObject({
      status: 400,
      cache: "no-store",
    });
});

test("a hostname of the mind's zones answers the log only while the log's last record lists it", async () => {
  const stack = await mindWithStack();
  const { log, env } = stack;
  expect(await logAt(env, "www.example.com")).toMatchObject({ status: 404, cache: "no-store" });
  await sent(stack, log.genesis);
  expect(await logAt(env, "www.example.com")).toMatchObject({ status: 404 });
  const listed = await log.next(log.genesis, { hostnames: [MIND_HOSTNAME, "www.example.com"] });
  await sent(stack, listed);
  expect(await logAt(env, "www.example.com")).toMatchObject({
    status: 200,
    cache: "no-store",
    body: { mind: log.mind, records: [log.genesis, listed] },
  });
  const unlisted = await log.next(listed, { hostnames: [MIND_HOSTNAME] });
  await sent(stack, unlisted);
  expect(await logAt(env, "www.example.com")).toMatchObject({ status: 404 });
  // the control plane's hostname answers whatever the record lists
  await sent(stack, await log.next(unlisted, { hostnames: ["elsewhere.example.org"] }));
  expect(await logAt(env, MIND_HOSTNAME)).toMatchObject({ status: 200, body: { mind: log.mind } });
  expect(await logAt(env, "elsewhere.example.org")).toMatchObject({ status: 200 });
});

/** A mind with its stack on SQLite, and its root context: a log with the stream's own rule for
 *  idempotency keys. */
async function mindWithStack() {
  const log = await newIdentityLog([MIND_HOSTNAME]);
  return { log, ...sqliteStack({ mindId: log.mind }), root: memoryStream("/") };
}

type MindWithStack = Awaited<ReturnType<typeof mindWithStack>>;

/** The request that posts `body` to the intake. */
function requestOf(body: unknown) {
  const sendsBytes = typeof body === "string" || body instanceof ReadableStream;
  return new Request(LOG_URL, {
    method: "POST",
    body: sendsBytes ? body : JSON.stringify(body),
    // a stream as a request's body needs this in Node
    ...(body instanceof ReadableStream && { duplex: "half" }),
  });
}

/** What a sender gets for `body`: the intake's answer as the boundary gives it out, and the
 *  delivery of the facts to `/` that runs after it under `waitUntil`, awaited here before this
 *  answers (core/boundary-worker src/identity-delivery.ts).
 *  `append: "fails"`: the mind cannot be reached; a function: the appends of the events that it
 *  names fail. `mark: "fails"`: the event is stored and the auth Worker is not told. */
async function sent(
  { env, root }: Pick<MindWithStack, "env" | "root">,
  body: unknown,
  fails: { append?: "fails" | ((event: StreamEventInput) => boolean); mark?: "fails" } = {},
) {
  const delivery: Promise<unknown>[] = [];
  const answer = identityIntakeAnswer(
    await identityIntakeResponse(env, requestOf(body)),
    {
      identityFactsToDeliver: () => identityFactsToDeliver(env),
      identityFactsDelivered: async (ids) => {
        if (fails.mark) throw new Error("the auth Worker was not reached");
        await identityFactsDelivered(env, ids);
      },
    },
    async (events) => {
      const failing = fails.append === "fails" || (fails.append && events.some(fails.append));
      if (failing) throw new Error("the mind was not reached");
      // as the mind Worker appends what the boundary hands it: as the platform
      root.stream.append(
        ...events.map((event) => ({ ...event, source: { platform: true as const } })),
      );
    },
    (work) => delivery.push(work),
  );
  await Promise.all(delivery);
  return { status: answer.status, body: await answer.json() };
}

/** The log of the mind `log.mind` that `/` has folded from its events, as the Mind contract's
 *  reduce folds them: each event into the log of the mind id that it names. */
function foldedBy({
  log,
  root,
}: {
  log: Pick<MindWithStack["log"], "mind">;
  root: MindWithStack["root"];
}) {
  let identities = {};
  for (const event of root.events) {
    const next =
      event.type === "events.iterate.com/mind/identity-record-accepted"
        ? identitiesAfterAccepted(identities, IdentityRecordAccepted.parse(event.payload))
        : identitiesAfterRefused(
            identities,
            IdentityRecordRefused.parse(event.payload),
            event.offset,
          );
    identities = next || identities;
  }
  return identityOfMind(identities, log.mind);
}

/** How many rows the stack's database has in `table`, which may end with a `where`. */
function rowsIn({ db }: Pick<MindWithStack, "db">, table: string) {
  return db.prepare(`select count(*) as rows from ${table}`).get()?.rows;
}

/** `env` whose first statement that contains `sql` runs `step` once, after the statement's own
 *  work or `"before"` it: what another request does in the middle of this one. */
function withStep(
  env: Env,
  sql: string,
  step: () => Promise<void>,
  when: "after" | "before" = "after",
): Env {
  let stepped = false;
  const once = async () => {
    if (stepped) return;
    stepped = true;
    await step();
  };
  const interleaved = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      ...statement,
      bind: (...values: unknown[]) => interleaved(statement.bind(...values)),
      first: async () => {
        const row = await statement.first();
        await once();
        return row;
      },
      all: async () => {
        if (when === "before") await once();
        return statement.all();
      },
      run: async () => {
        await once();
        return statement.run();
      },
      // the cast: of a prepared statement, the Worker calls these four members alone
    }) as D1PreparedStatement;
  return {
    ...env,
    DB: {
      ...env.DB,
      prepare: (text: string) =>
        text.includes(sql) ? interleaved(env.DB.prepare(text)) : env.DB.prepare(text),
    },
    // the cast: the fake database has the members that the Worker calls, as in `sqliteStack`
  } as Env;
}

/** `env` whose writes of an accepted record wait until two of them are asked for: two requests
 *  that both passed the check against one head, and write only then. */
function writesTogether(env: Env): Env {
  let arrived = 0;
  let release = () => {};
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      ...statement,
      bind: (...values: unknown[]) => waiting(statement.bind(...values)),
      run: async () => {
        arrived += 1;
        if (arrived === 2) release();
        await both;
        return statement.run();
      },
      // the cast: of a prepared statement, the intake's write calls `bind` and `run` alone
    }) as D1PreparedStatement;
  return {
    ...env,
    DB: {
      ...env.DB,
      prepare: (sql: string) =>
        sql.includes("insert into identity_records")
          ? waiting(env.DB.prepare(sql))
          : env.DB.prepare(sql),
    },
    // the cast: the fake database has the members that the Worker calls, as in `sqliteStack`
  } as Env;
}

/** The published log as `hostname` answers it. */
async function logAt(env: Env, hostname: string, after: string | null = null) {
  const answer = await identityLogResponse(env, { hostname, after });
  return {
    status: answer.status,
    cache: answer.headers.get("cache-control"),
    body: answer.status === 200 ? await answer.json() : null,
  };
}
