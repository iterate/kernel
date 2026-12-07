// ANOTHER MIND AS A SIGNER, on the Worker's own SQL (./test-support.ts `sqliteStack`): a mind is
// let in by its id, a sender in the hostname form is still taken by its hostname, and
// a rule by hostname is pinned to an id at its first use.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { errorCode } from "iterate/lib";
import { identityHashOf, type SignedRecord } from "iterate/mind-identity";
import {
  base64url,
  type Envelope,
  keyIdOf,
  signedMlDsa65,
  signedP256,
  statementOf,
  statementText,
  verifySignature,
} from "iterate/signed";
import { expect, test, vi } from "vitest";
import { newIdentityLog } from "../../lib/src/test-support/identity-log.ts";
import { identityIntakeResponse } from "./identity.ts";
import { enrolledHere, mindKeyOf, mindSignerOf } from "./minds.ts";
import { signedByStack, signedDeliveryByStack, stackKeyResponse } from "./stack-key.ts";
import { statementsResponse } from "./statements.ts";
import { sqliteStack, stackKeyPair } from "./test-support/index.ts";

const MIND = "iterate.example.com";
const SITE = { origin: `https://${MIND}`, rpId: MIND };
const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const NOTE = "events.iterate.com/test/note-added";

test("a member's passkey lets a mind in by its id, the mind's statement lands as itself, and an empty rule ends it", async () => {
  const { send, rule, peer, melds } = await stack("peer-one.net");
  expect(await send(await rule([`/minds/${peer.mind}/`]))).toMatchObject({ status: 200 });
  expect(melds()).toMatchObject([
    {
      domain: "peer-one.net",
      mind: peer.mind,
      append: `["/minds/${peer.mind}/"]`,
      pinned_at: null,
    },
  ]);
  expect(await send(await peer.signs({ path: `/minds/${peer.mind}/notes` }))).toMatchObject({
    status: 200,
    facts: [
      {
        path: `/minds/${peer.mind}/notes`,
        events: [
          {
            type: NOTE,
            idempotencyKey: `mind:${peer.mind}:/notes@4`,
            source: {
              signer: {
                principal: { actor: peer.mind, kind: "mind", hostname: "peer-one.net" },
                key: peer.key,
              },
            },
          },
        ],
      },
    ],
  });
  expect(await send(await rule([]))).toMatchObject({ status: 200 });
  expect(await send(await peer.signs({ path: `/minds/${peer.mind}/notes` }))).toMatchObject({
    status: 403,
    body: { refused: `${peer.mind} is not let in here` },
  });
});

test("a rule by hostname is pinned at its first use to the id that the hostname serves; then another id there is refused and shown", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { send, peer, melds, db, serve } = await stack("peer-pinned.net");
  // a rule by hostname: by `domain`, with no id
  db.prepare(
    `insert into mind_melds (domain, append, key, configured_at, configured_by)
     values ('peer-pinned.net', '["/minds/peer-pinned.net/"]', null, 1, 'user-owner')`,
  ).run();
  // its sender in the hostname form, then in the id form: both land
  for (const [form, path] of [
    ["hostname", "/minds/peer-pinned.net/notes"],
    ["id", `/minds/${peer.mind}/notes`],
  ] as const)
    expect(await send(await peer.signs({ path, form }))).toMatchObject({
      status: 200,
      facts: [{ path, events: [{ source: { signer: { principal: { actor: peer.mind } } } }] }],
    });
  expect(melds()).toMatchObject([
    { domain: "peer-pinned.net", mind: peer.mind, pinned_at: expect.any(Number), refused: null },
  ]);
  // the hostname now serves another mind: its statement is refused, and the row says so
  const other = await newIdentityLog(["peer-pinned.net"]);
  await serve(other, await other.next(other.genesis, { workingKeys: [peer.entry] }));
  vi.setSystemTime(Date.now() + 61_000);
  expect(
    await send(await peer.signs({ path: "/minds/peer-pinned.net/x", form: "hostname" })),
  ).toMatchObject({ status: 403 });
  expect(JSON.parse(melds()[0]!.refused as string)).toEqual({
    mind: other.mind,
    at: expect.any(Number),
  });
  // and the other id, by its own name, is no mind that is let in
  expect(
    await send(await peer.signs({ path: `/minds/${other.mind}/x`, from: other.mind })),
  ).toMatchObject({
    status: 403,
    body: { refused: "peer-pinned.net is let in here as another mind" },
  });
  vi.useRealTimers();
});

test("a statement that names an id refuses a hostname whose log is another mind's", async () => {
  const { send, rule, peer, melds } = await stack("peer-liar.net");
  await send(await rule([`/minds/${peer.mind}/`]));
  expect(
    await send(
      await peer.signs({
        path: `/minds/${peer.mind}/x`,
        fromHost: "peer-liar.net",
        from: "c".repeat(64),
      }),
    ),
  ).toMatchObject({
    status: 403,
    body: { refused: "peer-liar.net is let in here as another mind" },
  });
  // its log proves the id that is let in: nothing is shown to the owner
  expect(melds()).toMatchObject([{ refused: null }]);
});

test("a mind's statement is refused, with its own reason, where its rule does not reach", async () => {
  const { send, rule, peer, fetched } = await stack("peer-four.net");
  await send(await rule([`/minds/${peer.mind}/`]));
  expect(await send(await peer.signs({ path: "/agents/one" }))).toEqual({
    status: 403,
    body: {
      refused: `this key adds events under /minds/${peer.mind}/, /minds/peer-four.net/ alone`,
    },
    facts: [],
  });
  for (const path of [`/minds/${peer.mind}/../agents`, `/minds/${peer.mind}/./x`])
    expect(await send(await peer.signs({ path }))).toMatchObject({ status: 403, facts: [] });
  expect(
    await send(
      await peer.signs({
        path: `/minds/${peer.mind}/x`,
        type: "events.iterate.com/itx/subscription-configured",
      }),
    ),
  ).toEqual({
    status: 403,
    body: { refused: "events.iterate.com/itx/subscription-configured is the platform's own" },
    facts: [],
  });
  // one read of the mind's identity log from its genesis, and one on from the head it keeps
  expect(fetched).toEqual([
    "https://peer-four.net/.well-known/iterate",
    `https://peer-four.net/.well-known/iterate?after=${peer.head}`,
  ]);
});

// Each case is its own mind: a reader keeps a log for a minute by its hostname.
test("a working key that the log lists for another purpose signs no statement", async () => {
  const { send, rule, peer } = await stack("peer-eleven.net", { peerPurpose: "backups" });
  await send(await rule([`/minds/${peer.mind}/`]));
  expect(await send(await peer.signs({ path: `/minds/${peer.mind}/x` }))).toEqual({
    status: 403,
    body: { refused: "peer-eleven.net lists no such working key" },
    facts: [],
  });
});

test("an older rule sent again does not start a meld that a later rule ended, and is refused with no fact", async () => {
  const { send, rule, melds, peer } = await stack("peer-two.net");
  const older = await rule([`/minds/${peer.mind}/`], {}, -1_000);
  expect(await send(await rule([]))).toMatchObject({ status: 200 });
  expect(await send(older)).toEqual({
    status: 403,
    body: { refused: "a newer rule for this mind, or for this hostname, is in force here" },
    facts: [],
  });
  expect(melds()).toMatchObject([{ append: "[]" }]);
});

test("only a member's passkey sets a rule: a service's key and a melded mind are refused", async () => {
  const { send, rule, cloud, peer } = await stack("peer-three.net");
  await send(await rule([`/minds/${peer.mind}/`]));
  const refusal = { status: 403, body: { refused: "only a member's passkey sets a mind meld" } };
  expect(
    await send(
      await cloud(`/minds/${peer.mind}`, "events.iterate.com/mind-meld/configured", {
        append: ["/"],
        name: "peer-three.net",
      }),
    ),
  ).toMatchObject(refusal);
  expect(
    await send(
      await peer.signs({
        path: `/minds/${peer.mind}/x`,
        type: "events.iterate.com/mind-meld/configured",
        payload: { append: ["/agents/"], name: "peer-three.net" },
      }),
    ),
  ).toMatchObject(refusal);
});

test("migration 0021 adds columns alone: a Worker that knows no ids selects and upserts by domain on the migrated table", () => {
  const db = new DatabaseSync(":memory:");
  const folder = new URL("../migrations/", import.meta.url).pathname;
  for (const name of readdirSync(folder).sort()) db.exec(readFileSync(`${folder}${name}`, "utf8"));
  db.prepare("insert into users (id, email) values ('user-owner', 'owner@example.net')").run();
  // the upsert (configuredMeld) and the select (mindKeyOf) of a Worker that predates 0021
  const upsert = db.prepare(
    `insert into mind_melds (domain, append, key, configured_at, configured_by)
     values (?1, ?2, ?3, ?4, ?5)
     on conflict (domain) do update set append = excluded.append, key = excluded.key,
       configured_at = excluded.configured_at, configured_by = excluded.configured_by
     where excluded.configured_at >= mind_melds.configured_at`,
  );
  upsert.run("peer.net", '["/minds/peer.net/"]', null, 1, "user-owner");
  // a pinned row, then changed by that Worker
  db.prepare("update mind_melds set mind = ?1, pinned_at = 2 where domain = 'peer.net'").run(
    "b".repeat(64),
  );
  upsert.run("peer.net", '["/minds/peer.net/x/"]', null, 3, "user-owner");
  expect(
    db
      .prepare(`select append, key from mind_melds where domain = ?1 and append != '[]'`)
      .get("peer.net"),
  ).toEqual({ append: '["/minds/peer.net/x/"]', key: null });
  // one id has one row
  expect(() =>
    db
      .prepare(
        `insert into mind_melds (domain, mind, append, configured_at, configured_by)
         values ('other.net', ?1, '[]', 4, 'user-owner')`,
      )
      .run("b".repeat(64)),
  ).toThrow(/UNIQUE/);
});

async function keyPair() {
  const pair = (await crypto.subtle.generateKey(P256, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = base64url(
    new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer),
  );
  return { key: await keyIdOf(publicKey), publicKey, privateKey: pair.privateKey };
}

/** A mind at `MIND` on SQLite whose owner is a member by the config, with the Cloud's key under
 *  `/integrations/`, and the mind at `peerDomain`, whose identity log, truly signed, lists one
 *  ML-DSA-65 working key for `peerPurpose`, behind a fake `fetch` (`serve` puts another log
 *  there). `listed`: what this mind's own identity lists as its working key; its records go
 *  through the intake. `ownId`: this mind's id in the config, for a case that reads no log of its
 *  own. */
async function stack(
  peerDomain: string,
  {
    listed = "the stack's key",
    peerPurpose = "statements",
    ownId,
    peerHostnames = [peerDomain],
  }: {
    listed?: "the stack's key" | "another key" | "no record";
    peerPurpose?: string;
    ownId?: string;
    peerHostnames?: string[];
  } = {},
) {
  const [otherStackKey, peerWorking, peerUnlisted] = await Promise.all(
    Array.from({ length: 3 }, () => stackKeyPair()),
  );
  const [ownerKey, cloudKey, peerP256] = await Promise.all(Array.from({ length: 3 }, keyPair));
  const ownLog = await newIdentityLog([MIND]);
  const { env, db } = sqliteStack({ mindId: ownId || ownLog.mind });
  db.prepare("insert into users (id, email) values ('user-owner', 'owner@example.net')").run();
  const addKey = db.prepare(
    `insert into keys (id, user_id, actor, paths, public_key, format, label, added_via, added_by, added_at)
     values (?1, ?2, ?3, ?4, ?5, 'p256', ?6, 'test', 'user-owner', 0)`,
  );
  addKey.run(ownerKey.key, "user-owner", null, null, ownerKey.publicKey, "a passkey");
  addKey.run(
    cloudKey.key,
    null,
    "iterate-cloud",
    '["/integrations/"]',
    cloudKey.publicKey,
    "Cloud",
  );
  // THIS MIND'S OWN LOG, through the intake: the genesis, then the record that lists its key
  const intake = (signed: unknown) =>
    identityIntakeResponse(
      env,
      new Request(`https://${MIND}/.well-known/iterate`, {
        method: "POST",
        body: JSON.stringify(signed),
      }),
    );
  if (listed !== "no record" && !ownId) {
    const { publicKey } = (await (await stackKeyResponse(env)).json()) as { publicKey: string };
    await intake(ownLog.genesis);
    const ownKey =
      listed === "another key" ? otherStackKey.entry : { ...peerWorking.entry, publicKey };
    await intake(await ownLog.next(ownLog.genesis, { workingKeys: [ownKey] }));
  }
  const peerLog = await newIdentityLog(peerHostnames);
  const peerSecond = await peerLog.next(peerLog.genesis, {
    workingKeys: [{ ...peerWorking.entry, purpose: peerPurpose }],
  });
  type Served = { version: number; mind: string; head: string; records: SignedRecord[] };
  const servedAt = new Map<string, Served>();
  const logOf = async (mind: string, records: SignedRecord[]): Promise<Served> => ({
    version: 1,
    mind,
    head: await identityHashOf(records.at(-1)!.record),
    records,
  });
  servedAt.set(peerDomain, await logOf(peerLog.mind, [peerLog.genesis, peerSecond]));
  const fetched: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    const served = servedAt.get(url.hostname);
    if (!served) return new Response(null, { status: 404 });
    fetched.push(request.url);
    // `?after=<hash>`: the records after that one, as a mind's log answers
    const after = url.searchParams.get("after");
    if (!after) return Response.json(served);
    const hashes = await Promise.all(served.records.map(({ record }) => identityHashOf(record)));
    const at = hashes.indexOf(after);
    return at < 0
      ? new Response(null, { status: 404 })
      : Response.json({ ...served, records: served.records.slice(at + 1) });
  });
  /** `at`: how far from now it is dated; `lives`: how long after that it expires. */
  const statementFor = ({
    lives = 60_000,
    ...fields
  }: Partial<Parameters<typeof statementText>[0]> & {
    path: string;
    type: string;
    lives?: number;
  }) => {
    const at = Date.now() + (fields.at ?? 0);
    return statementText({ mind: MIND, ...fields, at, expires: at + lives });
  };
  const send = async (envelope: Envelope) => {
    const answer = await statementsResponse(
      env,
      new Request(`https://${MIND}/statements`, {
        method: "POST",
        body: JSON.stringify(envelope),
      }),
    );
    return {
      status: answer.status,
      body: await answer.json(),
      facts: decodeFacts(answer.headers.get(FACTS_HEADER) || ""),
    };
  };
  /** The owner's rule: `at` is how far from now it was signed, `lives` how long it lives then. */
  const owner = (path: string, payload: Record<string, unknown>, at = 0, lives?: number) =>
    signedP256(
      statementFor({ path, type: "events.iterate.com/mind-meld/configured", payload, at, lives }),
      ownerKey.privateKey,
      ownerKey.key,
    );
  return {
    env,
    db,
    ownId: ownId || ownLog.mind,
    melds: () => db.prepare("select * from mind_melds order by domain").all(),
    fetched,
    send,
    owner,
    /** The owner's rule for the peer, by its id, with the name the owner saw. */
    rule: (append: string[], more: Record<string, unknown> = {}, at = 0, lives?: number) =>
      owner(`/minds/${peerLog.mind}`, { append, name: peerDomain, ...more }, at, lives),
    cloud: (path: string, type: string, payload: Record<string, unknown>) =>
      signedP256(statementFor({ path, type, payload }), cloudKey.privateKey, cloudKey.key),
    /** Another log at the peer's hostname from now on. */
    serve: async (
      log: Awaited<ReturnType<typeof newIdentityLog>>,
      head: Awaited<ReturnType<typeof peerLog.next>>,
    ) => servedAt.set(peerDomain, await logOf(log.mind, [log.genesis, head])),
    /** The peer's own log, these records of it, at `hostname` from now on. */
    serveAt: async (hostname: string, records: SignedRecord[], mind = peerLog.mind) =>
      servedAt.set(hostname, await logOf(mind, records)),
    peer: {
      log: peerLog,
      second: peerSecond,
      mind: peerLog.mind,
      head: await identityHashOf(peerSecond.record),
      key: peerWorking.key,
      publicKey: peerWorking.publicKey,
      entry: peerWorking.entry,
      /** A statement from the peer, as `itx.minds` sends one, signed with the working key that
       *  its log lists: by id, or by hostname (the hostname form).
       *  `by`: signed with a key that the log does not list, under its own id; or under the
       *  listed key's id with a P-256 key, or with another ML-DSA-65 key. */
      signs: (fields: {
        path: string;
        type?: string;
        payload?: Record<string, unknown>;
        by?: "an unlisted key" | "P-256" | "a forger" | Awaited<ReturnType<typeof stackKeyPair>>;
        form?: "id" | "hostname";
        from?: string;
        fromHost?: string;
      }) => {
        const sender =
          fields.form === "hostname"
            ? { mind: MIND, from: fields.fromHost || peerDomain }
            : {
                mind: ownId || ownLog.mind,
                from: fields.from || peerLog.mind,
                fromHost: fields.fromHost || peerDomain,
              };
        const statement = statementFor({
          ...sender,
          path: fields.path,
          type: fields.type || NOTE,
          payload: fields.payload || { text: "hello" },
          about: ["/notes@4"],
        });
        if (typeof fields.by === "object")
          return signedMlDsa65(statement, fields.by.privateKey, fields.by.key);
        if (fields.by === "an unlisted key")
          return signedMlDsa65(statement, peerUnlisted.privateKey, peerUnlisted.key);
        if (fields.by === "P-256")
          return signedP256(statement, peerP256.privateKey, peerWorking.key);
        if (fields.by === "a forger")
          return signedMlDsa65(statement, peerUnlisted.privateKey, peerWorking.key);
        return signedMlDsa65(statement, peerWorking.privateKey, peerWorking.key);
      },
    },
  };
}
