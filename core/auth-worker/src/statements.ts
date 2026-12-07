import { type Envelope, envelopeOf, PLATFORM_NAMESPACES, statementHashOf } from "iterate/signed";
import { type Facts, withFacts } from "iterate/facts";
import { isBlocked } from "./blocked.ts";
import { configOf, type Env } from "./env.ts";
import { canonicalPath, underPaths } from "./key-rules.ts";
import { personKeyRefusal, verifiedStatement } from "./keys.ts";
import { configuredMeld } from "./minds.ts";

export const MOST_PAYLOAD_BYTES = 64 * 1024;
const MOST_OUTSIDER_ENVELOPE_BYTES = MOST_PAYLOAD_BYTES + 8 * 1024;
export const OUTSIDER_STATEMENTS_AN_HOUR = 20;
const HOUR_MS = 3600 * 1000;

const bytesOf = (value: string) => new TextEncoder().encode(value).length;

export async function statementsResponse(env: Env, request: Request): Promise<Response> {
  const envelope = envelopeOf(await request.json().catch(() => null));
  if (!envelope)
    return Response.json(
      { refused: "send an envelope, { statement, signature }, as JSON" },
      { status: 400 },
    );
  const admitted = await admittedStatement(env, envelope);
  if ("refused" in admitted)
    return Response.json({ refused: admitted.refused }, { status: admitted.status || 403 });
  return withFacts(Response.json(admitted.answer), admitted.facts);
}

export async function admittedStatement(
  env: Env,
  envelope: Envelope,
): Promise<
  | {
      answer: { path: string; type: string; idempotencyKey: string };
      facts: Facts;
      signer: { email?: string; actor: string; member: boolean };
    }
  | { refused: string; status?: number }
> {
  const verified = await verifiedStatement(env, envelope, { once: false });
  if ("refused" in verified) return refused(verified.refused);
  const { signer, statement, paths } = verified;
  const notThisPerson = personKeyRefusal(signer, statement.path);
  if (notThisPerson) return { refused: notThisPerson };
  const outsider = signer.principal.email && !signer.member ? signer.principal.email : null;
  if (outsider && (await isBlocked(env, outsider)))
    return refused(`${outsider} is blocked here, so its key signs nothing`);
  if (
    outsider &&
    (bytesOf(JSON.stringify(statement.payload || {})) > MOST_PAYLOAD_BYTES ||
      bytesOf(envelope.statement) + bytesOf(JSON.stringify(envelope.signature)) >
        MOST_OUTSIDER_ENVELOPE_BYTES)
  )
    return refused(
      "a statement of someone who is no member here holds a payload of at most 64 KiB of JSON",
      413,
    );
  // A rule that lets a mind in is a member's alone: a melded mind must never widen its own rule.
  if (statement.type.startsWith("events.iterate.com/mind-meld/") && !signer.member)
    return refused("only a member's passkey sets a mind meld");
  if (statement.type === "events.iterate.com/mind-meld/configured") {
    // the row first: the event is the record, the row its copy for the check of a mind's statement
    const meld = await configuredMeld(env, {
      path: statement.path,
      payload: statement.payload,
      at: statement.at,
      by: signer.principal.actor,
      own: configOf(env),
    });
    if ("refused" in meld) return refused(meld.refused);
  }
  if (!canonicalPath(statement.path))
    return { refused: "name the context by its own path: no empty, . or .. segment" };
  if (!underPaths(statement.path, paths))
    return {
      refused: paths?.length
        ? `this key adds events under ${paths.join(", ")} alone`
        : "this key adds no events: it only lends a capability",
    };
  if (
    PLATFORM_NAMESPACES.some((namespace) =>
      statement.type.startsWith(`events.iterate.com/${namespace}/`),
    )
  )
    return { refused: `${statement.type} is the platform's own` };
  const hash = await statementHashOf(envelope.statement);
  // last, so that a statement which is refused counts for nothing
  if (outsider && !(await countedForOutsider(env, signer.key, hash)))
    return refused(
      `this key signed ${OUTSIDER_STATEMENTS_AN_HOUR} statements in the last hour, the most for someone who is no member here. Try again later`,
      429,
    );
  const idempotencyKey =
    signer.principal.kind === "mind" && statement.about?.length
      ? `mind:${signer.principal.actor}:${statement.about.join(" ")}`
      : `statement:${hash}`;
  return {
    answer: { path: statement.path, type: statement.type, idempotencyKey },
    signer: {
      ...(signer.principal.email && { email: signer.principal.email }),
      actor: signer.principal.actor,
      member: signer.member,
    },
    facts: [
      {
        path: statement.path,
        storeFirst: true,
        events: [
          {
            type: statement.type,
            payload: statement.payload,
            idempotencyKey,
            signed: envelope,
            source: {
              signer: { principal: signer.principal, key: signer.key, member: signer.member },
            },
          },
        ],
      },
    ],
  };
}

async function countedForOutsider(env: Env, key: string, hash: string): Promise<boolean> {
  const now = Date.now();
  const [, counted] = await env.DB.batch<{ hash: string }>([
    env.DB.prepare("delete from outsider_statements where at <= ?1").bind(now - HOUR_MS),
    env.DB.prepare(
      `insert into outsider_statements (hash, key, at)
       select ?1, ?2, ?3
       where exists (select 1 from outsider_statements where hash = ?1)
          or (select count(*) from outsider_statements where key = ?2 and at > ?3 - ${HOUR_MS})
             < ${OUTSIDER_STATEMENTS_AN_HOUR}
       on conflict (hash) do update set at = outsider_statements.at
       returning hash`,
    ).bind(hash, key, now),
  ]);
  return Boolean(counted?.results.length);
}

function refused(reason: string, status?: number) {
  console.info({ event: "auth.statement-refused", reason });
  return status ? { refused: reason, status } : { refused: reason };
}
