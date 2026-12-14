import { reportIssue } from "iterate/lib";
import {
  IdentityHash,
  identityHashOf,
  IdentityRecord,
  type IdentityState,
  type NextIdentity,
  nextIdentity,
  RECORD_MAX_BYTES,
  SignedRecord,
} from "iterate/mind-identity";
import {
  deadlineIn,
  IdentityRecordAccepted,
  IdentityRecordRefused,
  jsonOf,
  LOG_PAGE_BYTES,
  type PublishedLog,
  SIGNED_RECORD_MAX_BYTES,
  textWithin,
} from "iterate/mind-identity-log";
import type { IdentityFact } from "iterate/workers";
import * as v from "valibot";
import { configOf, type Env } from "./env.ts";

type AcceptedRow = {
  hash: string;
  mind: string;
  position: number;
  record: string;
  signatures: string;
  signed_by: string;
};

type RefusedRow = {
  hash: string;
  mind: string;
  reason: string;
  message: string;
  record: string;
  signatures: string;
};

export async function identityOf(env: Env): Promise<IdentityState> {
  const expected = configOf(env).mindId;
  const head = await env.DB.prepare(
    `select hash, position, record from identity_records
     where mind = ?1 order by position desc limit 1`,
  )
    .bind(expected)
    .first<Pick<AcceptedRow, "hash" | "position" | "record">>();
  if (!head) return { expected, head: null, position: 0, current: null };
  return {
    expected,
    head: head.hash,
    position: head.position,
    current: v.parse(IdentityRecord, JSON.parse(head.record)),
  };
}

const encoder = new TextEncoder();

const BODY_READ_MS = 10_000;

export async function identityIntakeResponse(env: Env, request: Request): Promise<Response> {
  const deadline = deadlineIn(BODY_READ_MS);
  const body = await textWithin(request, SIGNED_RECORD_MAX_BYTES, deadline.expiry).finally(
    deadline.clear,
  );
  const signed = v.safeParse(SignedRecord, body ? jsonOf(body) : null);
  // Reject lone surrogates and over-limit UTF-8 byte lengths before hashing or DB reads.
  if (
    !signed.success ||
    !signed.output.record.isWellFormed() ||
    encoder.encode(signed.output.record).length > RECORD_MAX_BYTES
  ) {
    console.info({ event: "auth.identity-record-refused", reason: "not-a-signed-record" });
    return Response.json(
      {
        answer: "refused",
        reason: "not-a-signed-record",
        message: `Send { record, signatures } as JSON, in at most ${SIGNED_RECORD_MAX_BYTES} bytes and ten seconds.`,
      },
      { status: 400 },
    );
  }
  const hash = await identityHashOf(signed.output.record);
  for (let look = 0; look < 2; look++) {
    const known = await env.DB.prepare(
      `select mind, position from identity_records where hash = ?1`,
    )
      .bind(hash)
      .first<Pick<AcceptedRow, "mind" | "position">>();
    if (known) return Response.json({ answer: "known", hash, ...known });
    const state = await identityOf(env);
    const next = await nextIdentity(state, signed.output);
    if ("known" in next) continue;
    if ("reason" in next) {
      const refusal = await refusedResponse(env, hash, signed.output, state, next);
      if (refusal) return refusal;
      continue;
    }
    const row = {
      hash,
      mind: next.state.expected,
      position: next.state.position,
      record: signed.output.record,
      signatures: JSON.stringify(signed.output.signatures),
      signed_by: JSON.stringify(next.signedBy),
    };
    // What the record takes in a published page: its entry as JSON, and the comma after it.
    const pageBytes = encoder.encode(JSON.stringify(pageEntryOf(row))).length + 1;
    if (!(await writtenAtHead(env, row, state.head, pageBytes))) continue;
    console.info({
      event: "auth.identity-record-accepted",
      mind: row.mind,
      hash,
      position: row.position,
    });
    return Response.json({ answer: "accepted", hash, mind: row.mind, position: row.position });
  }
  return Response.json(
    {
      answer: "retry",
      reason: "busy",
      message: "Other records were accepted at the same moment. Send the same request again.",
    },
    { status: 503, headers: { "retry-after": "1" } },
  );
}

const pageEntryOf = (row: Pick<AcceptedRow, "record" | "signatures">) => ({
  record: row.record,
  signatures: v.parse(IdentityRecordAccepted.entries.signatures, JSON.parse(row.signatures)),
});

async function writtenAtHead(
  env: Env,
  row: AcceptedRow,
  head: string | null,
  pageBytes: number,
): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `insert into identity_records
       (hash, mind, prev, position, record, signatures, signed_by, page_bytes, accepted_at)
     select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
     where (select hash from identity_records where mind = ?2 order by position desc limit 1) is ?3
     on conflict do nothing`,
  )
    .bind(
      row.hash,
      row.mind,
      head,
      row.position,
      row.record,
      row.signatures,
      row.signed_by,
      pageBytes,
      Date.now(),
    )
    .run();
  return meta.changes > 0;
}

const CHECK_FAULTS: ReadonlySet<string> = new Set([
  "state-not-valid",
  "no-ml-dsa-runtime",
  "check-failed",
]);

async function refusedResponse(
  env: Env,
  hash: string,
  signed: SignedRecord,
  state: IdentityState,
  { reason, message, signedByCurrentRoot }: Extract<NextIdentity, { reason: string }>,
): Promise<Response | null> {
  if (CHECK_FAULTS.has(reason)) {
    reportIssue("auth.identity-check-failed", new Error(message), { reason, hash });
    return Response.json({ answer: "failed", reason, message }, { status: 500 });
  }
  console.info({ event: "auth.identity-record-refused", reason, hash, signedByCurrentRoot });
  const answer = Response.json(
    { answer: "refused", reason, message },
    { status: reason === "not-next" ? 409 : 400 },
  );
  if (!signedByCurrentRoot) return answer;
  const { meta } = await env.DB.prepare(
    `insert into identity_refusals (hash, mind, reason, message, record, signatures, refused_at)
     select ?1, ?2, ?3, ?4, ?5, ?6, ?7
     where (select hash from identity_records where mind = ?2 order by position desc limit 1) is ?8
       and not exists (select 1 from identity_records where hash = ?1)
     on conflict do nothing`,
  )
    .bind(
      hash,
      state.expected,
      reason,
      message,
      signed.record,
      JSON.stringify(signed.signatures),
      Date.now(),
      state.head,
    )
    .run();
  if (meta.changes > 0) return answer;
  // Nothing was written: the record has its one refusal already, or the rows moved on.
  const refusedBefore = await env.DB.prepare(
    `select 1 as refused from identity_refusals where hash = ?1`,
  )
    .bind(hash)
    .first();
  if (refusedBefore) return answer;
  return null;
}

const FACTS_AT_ONCE = 8;

export async function identityFactsToDeliver(env: Env): Promise<IdentityFact[]> {
  const { results: accepted } = await env.DB.prepare(
    `select hash, mind, position, record, signatures, signed_by from identity_records
     where delivered_at is null order by mind, position limit ?1`,
  )
    .bind(FACTS_AT_ONCE)
    .all<AcceptedRow>();
  const { results: refused } = await env.DB.prepare(
    `select hash, mind, reason, message, record, signatures from identity_refusals
     where delivered_at is null order by refused_at limit ?1`,
  )
    .bind(FACTS_AT_ONCE - accepted.length)
    .all<RefusedRow>();
  return [...accepted.map(acceptedFact), ...refused.map(refusedFact)];
}

function acceptedFact(row: AcceptedRow): IdentityFact {
  return {
    id: `accepted:${row.hash}`,
    mind: row.mind,
    event: {
      type: "events.iterate.com/mind/identity-record-accepted",
      idempotencyKey: `mind/identity-record:${row.hash}`,
      payload: v.parse(IdentityRecordAccepted, {
        mind: row.mind,
        hash: row.hash,
        record: row.record,
        signatures: JSON.parse(row.signatures),
        signedBy: JSON.parse(row.signed_by),
      }),
    },
  };
}

function refusedFact(row: RefusedRow): IdentityFact {
  return {
    id: `refused:${row.hash}`,
    event: {
      type: "events.iterate.com/mind/identity-record-refused",
      idempotencyKey: `mind/identity-record-refused:${row.hash}`,
      payload: v.parse(IdentityRecordRefused, { ...row, signatures: JSON.parse(row.signatures) }),
    },
  };
}

export async function identityFactsDelivered(env: Env, ids: string[]): Promise<void> {
  const now = Date.now();
  const marks = v.parse(v.pipe(v.array(v.pipe(v.string(), v.maxLength(200))), v.maxLength(4 * FACTS_AT_ONCE)), ids)
    .flatMap((id) => {
      const [, table, hash] = /^(accepted|refused):([0-9a-f]{64})$/.exec(id) || [];
      if (!hash) return [];
      return env.DB.prepare(
        `update ${table === "accepted" ? "identity_records" : "identity_refusals"}
         set delivered_at = ?1 where hash = ?2 and delivered_at is null`,
      ).bind(now, hash);
    });
  if (marks.length > 0) await env.DB.batch(marks);
}

export async function identityLogResponse(
  env: Env,
  { hostname, after }: { hostname: string; after: string | null },
): Promise<Response> {
  const { mindId, controlPlaneHostname } = configOf(env);
  const headers = { "cache-control": "no-store" };
  const state = await identityOf(env);
  if (hostname !== controlPlaneHostname && !state.current?.hostnames.includes(hostname))
    return new Response("Not found\n", { status: 404, headers });
  let position = 0;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- the protocol tells an absent `after` (the whole log) from an empty one, which names no record and is refused as any text that is no hash
  if (after !== null) {
    if (!v.safeParse(IdentityHash, after).success)
      return Response.json(
        { error: "`after` is a record's hash: 64 lowercase hex characters" },
        { status: 400, headers },
      );
    const row = await env.DB.prepare(
      `select position from identity_records where mind = ?1 and hash = ?2`,
    )
      .bind(mindId, after)
      .first<{ position: number }>();
    if (!row)
      return Response.json(
        { error: "`after` is no record of this mind's log" },
        { status: 404, headers },
      );
    position = row.position;
  }
  // The rows are put in order here: an `order by` outside the sub-select would sort them again.
  const { results } = await env.DB.prepare(
    `select position, record, signatures from (
       select record, signatures, position,
         sum(page_bytes) over (order by position) - page_bytes as bytes_before
       from identity_records
       where mind = ?1 and position > ?2 and position <= ?3
       order by position limit 64
     ) where bytes_before <= ?4`,
  )
    .bind(mindId, position, state.position, LOG_PAGE_BYTES - 1024)
    .all<Pick<AcceptedRow, "position" | "record" | "signatures">>();
  const log: PublishedLog = {
    version: 1,
    mind: mindId,
    head: state.head,
    records: results.toSorted((one, other) => one.position - other.position).map(pageEntryOf),
  };
  return Response.json(log, { headers });
}
