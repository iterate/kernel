// installer.ts — `iterate installer`: A TIME-BOUND WAY INTO A MIND FOR WHOEVER INSTALLS IT. Run
// by whoever holds the mind's Cloudflare account: that holding is the proof, as it is for a
// deploy and for `iterate recover`. The command finds the mind by its zone and writes one row to
// the auth Worker's database through Cloudflare's D1 API: the hash of a new random token, and
// when it ends. Until then the auth Worker takes that token as a member of the mind with no
// address (core/auth-worker `installer.ts`): `ITERATE_MIND_TOKEN` for this CLI, a bearer for the
// API and the MCP server. Git clones and pushes with a repo's own token, which the API makes, at
// the mind's git app (`https://git.<zone>/repos/<name>`), where a push announces itself.
//
// The token is written to a file that only its owner reads, and to no terminal: a run's output
// is often a log. `--end` ends every live row of the mind; the token's holder ends its own with
// `POST /installer/end`, and a member on the mind's /sessions page.
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { z } from "zod";
import {
  type Cloudflare,
  cloudflare,
  cloudflareAccess,
  endAccess,
  resultOf,
} from "./cloudflare-access.ts";
import { deployedMind } from "./deploy.ts";
import { zoneForRecovery } from "./recover.ts";

/** What the auth Worker's token begins with (core/auth-worker `INSTALLER_TOKEN_PREFIX`). */
export const INSTALLER_TOKEN_PREFIX = "iterate-installer.";
/** What the row says made it (the auth Worker shows it on /sessions). */
export const INSTALLER_COMMAND = "installer-command";
/** A sign-in that is asked for this alone: the reads that find the mind, and D1's write. */
export const INSTALLER_SCOPES = [
  "zone.read",
  "workers-routes.read",
  "workers-scripts.read",
  "d1.write",
];
const MAX_MINUTES = 120;

/** A NEW TOKEN: the prefix and 32 random bytes as base64url; and its SHA-256 in hex, which is
 *  all the database gets (the auth Worker reads `sha256Hex` of the token's text). */
export function newInstallerToken() {
  const token = `${INSTALLER_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}

/** The row of a new way in, for the auth Worker's `installer_grants`. Times are epoch ms. */
export const installerGrantStatement = (grant: {
  hash: string;
  at: number;
  minutes: number;
  by?: string;
}) => ({
  sql: `insert into installer_grants (hash, made_by, made_at, expires_at) values (?1, ?2, ?3, ?4)`,
  params: [
    grant.hash,
    grant.by
      ? `${INSTALLER_COMMAND}: ${grant.by.slice(0, 80)}`
      : INSTALLER_COMMAND,
    grant.at,
    grant.at +
      Math.min(Math.max(1, Math.floor(grant.minutes)), MAX_MINUTES) * 60_000,
  ],
});

/** Every live row ends now. */
export const installerEndStatement = (at: number) => ({
  sql: `update installer_grants set ended_at = ?1, ended_by = ?2 where ended_at is null`,
  params: [at, INSTALLER_COMMAND],
});

/** The mind at `domain` and its auth database, by what the access to Cloudflare reaches. */
async function authDatabaseOf(
  cf: Cloudflare,
  domain: string,
  account?: string,
) {
  const zone = await zoneForRecovery(cf, domain, account);
  const routes =
    resultOf(
      z.array(z.object({ script: z.string().nullish() })),
      await cf("GET", `/zones/${zone.id}/workers/routes`),
    ) || [];
  const stageName = routes
    .map((route) => /^iterate-(.+)-boundary$/.exec(route.script || "")?.[1])
    .find(Boolean);
  const mind =
    stageName && (await deployedMind(cf, zone.account.id, stageName));
  if (!mind)
    throw new Error(
      `No mind is at ${domain}: no route there names a mind's boundary.`,
    );
  const name = `iterate-${mind.stageName}-auth-db`;
  const database = resultOf(
    z.array(z.object({ uuid: z.string(), name: z.string() })),
    await cf("GET", `/accounts/${zone.account.id}/d1/database?name=${name}`),
  )?.find((candidate) => candidate.name === name);
  if (!database)
    throw new Error(
      `The account has no database ${name}: the mind's sign-in is there.`,
    );
  return {
    mind,
    name,
    query: `/accounts/${zone.account.id}/d1/database/${database.uuid}/query`,
  };
}

export async function installerAccess(input: {
  domain: string;
  account?: string;
  minutes?: number;
  out?: string;
  by?: string;
  end?: boolean;
}) {
  if (!input.end && !input.out)
    throw new Error(
      "Pass --out <file>: the token is written there, for its owner alone, and shown nowhere.",
    );
  const access = await cloudflareAccess(
    INSTALLER_SCOPES,
    ({ url, code, minutes }) =>
      console.error(
        `Sign in at Cloudflare and approve the access. Check that the page shows the code ${code}. Select the account of the mind. The code works for ${minutes} minutes.\n${url.href}`,
      ),
  );
  try {
    const cf = cloudflare(access.token);
    const { mind, name, query } = await authDatabaseOf(
      cf,
      input.domain.toLowerCase(),
      input.account?.trim(),
    );
    const at = Date.now();
    const { token, hash } = newInstallerToken();
    const statement = input.end
      ? installerEndStatement(at)
      : installerGrantStatement({
          hash,
          at,
          minutes: input.minutes ?? 30,
          by: input.by,
        });
    const ran = await cf("POST", query, statement);
    if (ran.status !== 200)
      throw new Error(
        `Cloudflare did not run the statement on ${name} (${ran.status}: ${ran.error}).`,
      );
    if (input.end)
      return {
        message: `Every installer's way into ${mind.controlPlaneHostname} is ended.`,
      };
    writeFileSync(input.out!, token, { mode: 0o600 });
    const until = new Date(Number(statement.params[3])).toISOString();
    return {
      mind: mind.controlPlaneHostname,
      until,
      message: `The installer may act at ${mind.controlPlaneHostname} until ${until}. Its token is in ${input.out}: ITERATE_MIND=${mind.controlPlaneHostname} ITERATE_MIND_TOKEN="$(cat ${input.out})" iterate itx run … . End it sooner: iterate installer --domain ${input.domain} --end.`,
    };
  } finally {
    await endAccess(access);
  }
}
