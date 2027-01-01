import {
  type Envelope,
  envelopeOf,
  statementHashOf,
  statementOf,
  VAULT_EXCHANGE,
  verifySignature,
} from "iterate/signed";
import type { Verified } from "iterate/workers";
import { configOf, type Env, issuerOf } from "./env.ts";
import { isMember } from "./members.ts";
import { isForThisMind, mindKeyOf, mindSignerOf } from "./minds.ts";
import { stackKeyOf } from "./stack-key.ts";

const MAX_LIFETIME_MS = 24 * 3600 * 1000;
const AT_AHEAD_MS = 60 * 1000;

export const UNKNOWN_KEY = "the key is not one this mind knows";

export type KnownKey = {
  principal: { actor: string; email?: string; kind?: "mind"; hostname?: string };
  publicKey: string;
  label: string;
  format: Envelope["signature"]["format"];
  paths?: string[]; // none: a person's key, or another mind's
  settle?: () => Promise<string | null>;
  provide?: string; // the capability a service's key may lend (./key-tokens.ts)
  outsider?: boolean; // a passkey added while its owner was no member (../migrations/0016)
};

export async function verifiedStatement(
  env: Env,
  value: unknown,
  { once = true, exchange = false } = {},
): Promise<
  | (Exclude<Verified, { refused: string }> & {
      paths?: string[];
      provide?: string;
      outsider?: boolean;
    })
  | { refused: string }
> {
  const envelope = envelopeOf(value);
  if (!envelope) return { refused: "not an envelope: { statement, signature }" };
  const stack = await stackKeyOf(env);
  const local = envelope.signature.key === stack.key;
  let key: KnownKey | { refused: string } | null;
  if (exchange) {
    // Only the vault may ask for this check. No member keys or event append rights.
    const fields = statementOf(envelope.statement);
    if ("refused" in fields || fields.type !== VAULT_EXCHANGE ||
        fields.at >= fields.expires || fields.expires - fields.at > 60_000)
      return { refused: "expected a short-lived vault exchange" };
    if (local) {
      const { mindId: actor, controlPlaneHostname: hostname } = configOf(env);
      if (fields.from !== actor || fields.fromHost !== hostname) return { refused: "wrong local issuer" };
      key = { principal: { kind: "mind", actor, hostname }, format: "ML-DSA-65", publicKey: stack.publicKey, label: "vault" };
    } else {
      const remote = await mindSignerOf(env, envelope);
      if (!remote || "refused" in remote) return remote ?? { refused: "expected a mind" };
      if (isForThisMind(remote.mind, configOf(env))) return { refused: "wrong local key" };
      key = remote.key;
    }
  } else {
    if (local) return { refused: "the stack's own key signs for others, not for this stack" };
    key = (await knownKey(env, envelope.signature.key)) || (await mindKeyOf(env, envelope));
  }
  if (!key) return { refused: UNKNOWN_KEY };
  if ("refused" in key) return key;
  if (key.format !== envelope.signature.format)
    return { refused: `this key signs as ${key.format}` };
  const issuer = issuerOf(env);
  const checked = await verifySignature(envelope, key.publicKey, {
    origin: issuer,
    rpId: new URL(issuer).hostname,
  });
  if ("refused" in checked) return checked;
  const statement = statementOf(envelope.statement);
  if ("refused" in statement) return statement;
  if (!isForThisMind(statement.mind, configOf(env)))
    return { refused: "the statement is for another mind" };
  if (statement.from && key.principal.kind !== "mind")
    return { refused: "a statement from a mind is signed with that mind's key" };
  const now = Date.now();
  if (statement.expires <= now) return { refused: "the statement has expired" };
  if (statement.expires > now + MAX_LIFETIME_MS)
    return { refused: "the statement expires more than a day from now" };
  if (statement.at > now + AT_AHEAD_MS)
    return { refused: "the statement is dated more than a minute from now" };
  if (statement.at < now - MAX_LIFETIME_MS)
    return { refused: "the statement is dated more than a day ago" };
  if (once) {
    // a repeat cannot insert, so a statement counts once
    const [, inserted] = await env.DB.batch([
      env.DB.prepare(`delete from statements where expires <= ?1`).bind(now),
      env.DB.prepare(
        `insert into statements (hash, expires) values (?1, ?2) on conflict do nothing`,
      ).bind(await statementHashOf(envelope.statement), statement.expires),
    ]);
    if (!inserted?.meta.changes) return { refused: "the statement was seen before" };
  }
  // last, so that a refused or repeated statement writes nothing here
  const unsettled = await key.settle?.();
  if (unsettled) return { refused: unsettled };
  return {
    signer: {
      principal: key.principal,
      key: envelope.signature.key,
      label: key.label,
      member:
        key.principal.email && !key.outsider ? await isMember(env, key.principal.email) : false,
      userVerified: checked.userVerified,
    },
    statement,
    paths: key.paths,
    provide: key.provide,
    outsider: key.outsider,
  };
}

const personContextOf = (email: string) => `/people/${email.toLowerCase()}`;

export function personKeyRefusal(
  signer: Exclude<Verified, { refused: string }>["signer"],
  path?: string,
): string | null {
  const { email } = signer.principal;
  if (!email) return null;
  if (!signer.member && path !== personContextOf(email))
    return `${email} is not a member here, so its key signs only at its own context, ${personContextOf(email)}`;
  if (signer.userVerified === false)
    return "the passkey did not check that it is you, by a PIN, a fingerprint or a face";
  return null;
}

async function knownKey(env: Env, id: string): Promise<KnownKey | null> {
  const row = await env.DB.prepare(
    `select k.public_key, k.format, k.label, k.actor, k.paths, k.provide, k.outsider,
       u.id as user_id, u.email
     from keys k left join users u on u.id = k.user_id
     where k.id = ?1 and k.revoked_at is null`,
  )
    .bind(id)
    .first<{
      public_key: string;
      format: string;
      label: string;
      actor: string | null;
      paths: string | null;
      provide: string | null;
      outsider: number;
      user_id: string | null;
      email: string | null;
    }>();
  if (!row || (row.format !== "p256" && row.format !== "webauthn")) return null;
  const common = {
    publicKey: row.public_key,
    label: row.label,
    // one of the two, by the check above, which TypeScript does not narrow a `string` by
    format: row.format as KnownKey["format"],
  };
  if (row.user_id && row.email)
    return {
      ...common,
      principal: { actor: row.user_id, email: row.email },
      outsider: Boolean(row.outsider),
    };
  if (row.actor && row.paths)
    return {
      ...common,
      principal: { actor: row.actor },
      paths: JSON.parse(row.paths) as string[],
      provide: row.provide || undefined,
    };
  return null;
}
