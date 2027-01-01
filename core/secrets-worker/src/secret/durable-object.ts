import { DurableObject, env } from "cloudflare:workers";
import type {
  CloudClientName,
  SecretBodyField,
  SecretMaterial,
  SecretOperation,
  SecretProxy,
  SecretRefresh,
} from "iterate/api";
import {
  codedError,
  errorCode,
  fetchLeavingTheStack,
  ITERATE_CAUSE_HEADER,
  reportIssue,
} from "iterate/lib";
import { type Facts, withFacts } from "iterate/facts";
import { controlPlaneOriginOf, zoneOf } from "iterate/mind-config";
import {
  assertSecretPath,
  headerNamesASecret,
  placeholderOf,
  SECRET_FRAMES_HEADER,
  SECRET_OAUTH_CALLBACK_PATH,
  SECRET_HELD_HEADER,
  SECRET_USE_HEADER,
  secretPathsIn,
  VAULT_ANSWER_HEADER,
  type VaultAnswerKind,
} from "iterate/secret-placeholder";
import type {
  SecretAnswer,
  SecretDescription,
  SecretOAuthResult,
  SecretRefusal,
  SecretVerb,
  SecretVerbs,
} from "iterate/workers";
import * as v from "valibot";
import {
  ITERATE_STATEMENT_HEADER,
  mindFetchStatements,
  signedRequestHeaders,
  type Envelope,
} from "iterate/signed";
import type { PageCaller } from "../callback-page.ts";
import type { FrameFill } from "../frame-relay.ts";
import {
  bodyToFill,
  fieldsToFill,
  fillsForm,
  leavesAsRead,
  textOf,
  withBodyFilled,
} from "../body-placement.ts";
import {
  askOf,
  brokered,
  brokeredByMeld,
  cloudClientOf,
  cloudPinRefusal,
} from "../cloud-client.ts";
import { configOf, type Env } from "../env.ts";
import { meldSecretPathOf } from "iterate/simple-identity";
import { isMindControlPlaneHostname } from "iterate/signed";
import { decryptSecretMaterial, encryptSecretMaterial } from "../secret-at-rest.ts";
import {
  accountOf,
  beginSecretOAuth,
  completeSecretOAuth,
  grantRefusal,
  normalizeSecretOAuth,
  stateOf,
  type PendingSecretOAuth,
} from "../secret-oauth.ts";
import type { OAuthRefusal } from "../secret-oauth-callback.ts";
import { startLinkOf, type StartTarget } from "../secret-oauth-start.ts";
import { stackSecretDescription, stackSecretOf, stackSecretRefusal } from "../stack-secrets.ts";
import {
  accessTokenEnded,
  clientSecretReferenceOf,
  cloudOriginOf,
  githubAppJwt,
  hmacSha256Hex,
  isRecord,
  normalizeSecretRecord,
  oauthTokenRequest,
  originPinned,
  type ProxiedSecretRecord,
  proxiedSecretRecordOf,
  secretProxyOf,
  originsOf,
  pinRefusal,
  publicFieldsOf,
  secretUseOf,
  type SecretUse,
  SecretRefused,
  REFRESH_READS,
  refreshOnlyFieldRefusal,
  refreshSecretMaterial,
  RefreshUnanswered,
  secretMaterialStringOf,
  secretsEqual,
  secretValueOf,
  sha256Hex,
  substituteMindSecrets,
  SecretHmacSigningInput,
  SecretKeyDerivationInput,
  signSecretHmac,
  verifySecretEquals,
  verifySecretHmac,
  type SecretRecord,
} from "../secrets.ts";
import {
  ApprovalRule,
  bodyTextOf,
  fillsOfText,
  HELD_BODY_LIMIT,
  HeldAnswer,
  type HeldFills,
  heldOfText,
  isTightening,
  METHOD_HEADERS,
  methodsOf,
  requestOfText,
  requestText,
  ruleMatches,
  ruleNames,
} from "../approval.ts";
import { INDEX, SET } from "../approvals-index.ts";
import { type SealedCell, type SecretFact, type Signer, StoredSecret } from "./contract.ts";
import { lendRefusal, operationRefusal, placementRefusal } from "./refusals.ts";
import { runExchangeCode } from "./exchange-jail.ts";
import {
  generatedSigningMaterial,
  hmacKeyOf,
  SecretSealInput,
  SecretStatementInput,
  SecretUnsealInput,
  sealedText,
  signedStatement,
  signingKeyOf,
  underStatementPaths,
  unsealedText,
} from "./key-ops.ts";

type Current = StoredSecret;

const STACK_NONCE = "stack";

const OPERATIONS_PER_MINUTE = 300;
const FALSE_VERIFICATIONS_PER_MINUTE = 20;

const useOf = ({
  placement,
  operations,
  lendTo,
  statementPaths,
  bodyFields,
}: SecretUse): SecretUse => ({
  placement,
  operations,
  lendTo,
  statementPaths,
  bodyFields,
});

export type HeldRow = {
  digest: string;
  text: string;
  at: number;
  until: number;
  from?: string;
  state: "waiting" | "approved" | "rejected" | "sent";
  signer?: Signer;
  reason?: string;
};

export const HOLD_MS = 5 * 60_000;

export const MAX_WAITING = 50;

const HELD_ROW_MS = 24 * 60 * 60_000;

export const APPROVED = "events.iterate.com/secret/request-approved";
export const REJECTED = "events.iterate.com/secret/request-rejected";
export const RULE_CONFIGURED = "events.iterate.com/secret/approval-rule-configured";

type PendingAttempt = PendingSecretOAuth & {
  basedOn: number;
  authorizationUrl: string;
  ended?: { status: "declined" | "failed"; error: string; at: number };
};

type Revoke = Pick<PendingSecretOAuth["options"], "clientId" | "clientAuth" | "clientSecret" | "tokenEndpoint" | "revocationEndpoint" | "cloud">;

class GrantCancelled extends Error {}

type Completed = {
  revoke?: Revoke;
  nonce: string;
  version: number;
  scopes: string[];
  account?: { id: string; name: string | null };
};

type Collecting = {
  nonce: string;
  urls: string[];
  description?: string;
  fields?: CollectField[];
  redirectUrl?: string;
  until: number;
  use: SecretUse;
  anyoneWithLink: boolean;
};

type CollectField = v.InferOutput<typeof CollectField>;

const COLLECT_TTL_MS = 24 * 60 * 60_000;

const CollectField = v.object({
  name: v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/)),
  label: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  multiline: v.optional(v.boolean()),
  public: v.optional(v.boolean()),
  placeholder: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120))),
  pattern: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(500),
      v.check((pattern) => {
        try {
          new RegExp(pattern, "v");
          return true;
        } catch {
          return false;
        }
      }, "pattern is a regular expression, as HTML's pattern attribute takes it"),
    ),
  ),
});

const CollectInput = v.object({
  egress: v.object({ urls: v.array(v.string()) }),
  description: v.optional(v.pipe(v.string(), v.maxLength(4000))),
  fields: v.optional(
    v.pipe(
      v.array(CollectField),
      v.minLength(1),
      v.maxLength(10),
      v.check(
        (fields) => new Set(fields.map((field) => field.name)).size === fields.length,
        "field names are unique",
      ),
    ),
  ),
  redirectUrl: v.optional(
    v.pipe(
      v.string(),
      v.url(),
      v.check((url) => /^https?:$/.test(URL.parse(url)?.protocol ?? "")),
      v.check((value) => {
        const url = new URL(value);
        return !url.username && !url.password;
      }, "redirectUrl is an http(s) URL without credentials"),
    ),
  ),
  anyoneWithLink: v.optional(v.boolean()),
});

const SecretHmacVerificationInput = v.object({
  payload: v.union([v.string(), v.instance(Uint8Array)]),
  signature: v.string(),
  field: v.optional(v.pipe(v.string(), v.minLength(1))),
  derive: v.optional(SecretKeyDerivationInput),
  algorithm: v.optional(v.picklist(["SHA-256", "SHA-1"])),
  encoding: v.optional(v.picklist(["hex", "base64"])),
});

const deletedWhileStored = (path: string) =>
  `secret ${path}: it was deleted while this value was being stored, and the value is not kept. Set it again if it is still wanted`;

export type GrantRefresh =
  | { outcome: "refreshed" | "fresh" | "not-a-brokered-grant" }
  | { outcome: "failed"; error: string; answerLost?: true };
const GRANT_REFRESHED_AT = "grant-refreshed-at";
const GRANT_FRESH_MS = 60 * 60_000;
const STATUS_REFRESH_AT = "status-refresh-at";
const STATUS_REFRESH_MS = 10 * 60_000;
const EXPORT_PROOF_MS = 5 * 60_000;
const GRANT_TRIES = 2;

class RefreshFailed extends Error {
  readonly facts: SecretFact[];
  readonly lent: Facts;
  readonly answerLost: boolean;
  readonly askAgain: boolean;
  // Erasable syntax: no parameter properties.
  constructor(message: string, facts: SecretFact[], lent: Facts, unanswered?: RefreshUnanswered) {
    super(message);
    this.facts = facts;
    this.lent = lent;
    this.answerLost = Boolean(unanswered);
    this.askAgain = Boolean(unanswered) && !unanswered?.notAtOnce;
  }
}

class LendRefused extends Error {
  readonly facts: Facts;
  constructor(message: string, facts: Facts) {
    super(message);
    this.facts = facts;
  }
}

export type CollectionForm = Pick<
  Collecting,
  "urls" | "description" | "fields" | "use" | "anyoneWithLink"
> & { redirectOrigin?: string };

class RefreshFailedRefusal extends SecretRefused {}

export class SecretDurableObject extends DurableObject<Env> {
  #proxyOpened: { nonce: string; proxy: SecretProxy } | undefined;
  #statements = mindFetchStatements(64);
  // Single-flight refresh per cell nonce; newer callers queue behind an in-flight mint.
  #refreshing: { nonce: string; promise: Promise<SecretFact[]> } | undefined;

  #minute = { start: 0, operations: 0, falseVerifications: 0 };

  #waiting = new Map<string, Set<() => void>>();

  #pathOf(path: string): string {
    assertSecretPath(path);
    const named = this.ctx.id.name;
    if (named && named !== path) throw new Error(`this object is the secret ${named}, not ${path}`);
    return path;
  }

  #current(): Current | undefined {
    return this.ctx.storage.kv.get<Current>("current");
  }

  #version(): number {
    return this.ctx.storage.kv.get<number>("version") ?? 0;
  }

  #key(): string {
    return configOf(this.env).atRestKey.exposeSecret();
  }

  #stackSecret(path: string) {
    return stackSecretOf(configOf(this.env).cloudflareRealtime, path);
  }

  async secret(path: string, verb: string, input: unknown): Promise<unknown> {
    const stack = this.#stackSecret(this.#pathOf(path));
    if (stack) {
      if (verb === "describe") return stackSecretDescription(stack, path);
      throw stackSecretRefusal(path, verb);
    }
    const verbs: {
      [V in SecretVerb]: (input: SecretVerbs[V]["input"]) => Promise<SecretVerbs[V]["answer"]>;
    } = {
      set: (input) => this.#set(path, input),
      delete: () => this.#delete(path),
      deleteIfProxy: () => this.#deleteIfProxy(path),
      describe: () => this.#describe(path),
      importSealed: (input) => this.#importSealed(path, input.cell, input.proof),
      exportSealed: (input) => this.#exportSealed(path, input.proof, input.until),
      beginOAuth: (input) => this.#beginOAuth(path, input),
      oauthResult: (input) => this.#oauthResult(path, input),
      collectFromUser: (input) => this.#collectFromUser(path, input),
      signHmac: (input) => this.#signHmac(path, input),
      verifyHmac: (input) => this.#verifyHmac(path, input),
      verifyEquals: (input) => this.#verifyEquals(path, input),
      signStatement: (input) => this.#signStatement(path, input),
      generateSigningKey: (input) => this.#generateSigningKey(path, input),
      seal: (input) => this.#seal(path, input),
      unseal: (input) => this.#unseal(path, input),
    };
    if (!Object.hasOwn(verbs, verb))
      throw codedError("INVALID_INPUT", `secrets: ${JSON.stringify(verb)} is no verb of a secret`);
    return (verbs[verb as SecretVerb] as (input: unknown) => Promise<unknown>)(input);
  }

  async #set(path: string, input: unknown): Promise<SecretAnswer<{ path: string }>> {
    this.#pathOf(path);
    if (!isRecord(input))
      throw codedError(
        "INVALID_INPUT",
        "secrets.set: pass { material, urls, refresh?, public?, placement?, bodyFields?, operations?, lendTo? }, or { material: null, urls, proxy }",
      );
    if (input.proxy !== undefined)
      return {
        result: { path },
        facts: [{ path, events: [await this.#write(path, proxiedSecretRecordOf(input), {})] }],
      };
    const record = normalizeSecretRecord(input.material, {
      urls: input.urls,
      refresh: input.refresh,
      placement: input.placement,
      operations: input.operations,
      lendTo: input.lendTo,
      statementPaths: input.statementPaths,
      bodyFields: input.bodyFields,
    });
    const publicFields =
      input.public === undefined ? undefined : publicFieldsOf(input.material, input.public);
    return {
      result: { path },
      facts: [{ path, events: [await this.#write(path, record, { public: publicFields })] }],
    };
  }

  async #delete(path: string): Promise<SecretAnswer<{ path: string; revoked?: boolean }>> {
    this.#pathOf(path);
    const held = this.#current();
    const done = this.ctx.storage.kv.get<Completed>("completed");
    const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
    // Keep the outcome, never the token, if the provider cannot confirm revocation.
    // This also covers a delete while the provider is still exchanging the code.
    let revoked = this.ctx.storage.kv.get<boolean>("revoked");
    if (!held && !pending && revoked !== undefined) return { result: { path, revoked }, facts: [] };
    if (!this.#version() && !pending)
      throw codedError("SECRET_NOT_SET", `secret ${path}: never set — nothing to delete`);
    const revoke = held && done?.version === held.cell.version && done.revoke;
    if (revoke) this.ctx.storage.kv.put("revoked", false);
    const nonce = pending?.nonce ?? (held && done?.version === held.cell.version ? done.nonce : undefined);
    // Fence any in-flight #write before contacting the provider.
    this.ctx.storage.kv.put("deleted-through", this.#version());
    for (const key of ["current", "pending", "completed", "collecting"]) this.ctx.storage.kv.delete(key);
    if (revoke && held) {
      revoked = await this.#open(path, held)
        .then(({ material }) => this.#revoke(path, revoke, material))
        .catch(() => false);
      this.ctx.storage.kv.put("revoked", revoked);
    }
    await this.keepListed(path);
    if (held) console.info({ event: "secret.deleted", path, version: held.cell.version, revoked });
    const result = { path, ...(revoked !== undefined && { revoked }) };
    const events: SecretFact[] = nonce || (held && !this.#current())
      ? [{ type: "events.iterate.com/secret/deleted", payload: { ...result, ...(nonce && { nonce }) } }]
      : [];
    return { result, facts: events.length ? [{ path, events }] : [] };
  }

  // Synchronous look-and-drop so a concurrent write/attempt cannot race between check and delete.
  async #deleteIfProxy(path: string): Promise<SecretAnswer<{ path: string; deleted: boolean }>> {
    this.#pathOf(path);
    const held = this.#current();
    const now = Date.now();
    const attempt = this.ctx.storage.kv.get<PendingAttempt>("pending");
    const form = this.ctx.storage.kv.get<Collecting>("collecting");
    const byProxy =
      held?.cell.byProxy === true &&
      this.#version() === held.cell.version &&
      !(attempt && !attempt.ended && attempt.until > now) &&
      !(form && form.until > now);
    if (!byProxy) return { result: { path, deleted: false }, facts: [] };
    const { facts } = await this.#delete(path);
    return { result: { path, deleted: true }, facts };
  }

  async #describe(path: string): Promise<SecretDescription> {
    this.#pathOf(path);
    const current = this.#current();
    if (!current) return { path, set: false };
    const { cell } = current;
    const client = cell.refresh && "client" in cell.refresh ? cell.refresh.client : undefined;
    const cloud = client && "cloud" in client ? client : undefined;
    return {
      path,
      set: true,
      urls: cell.urls,
      ...(cell.refresh && { refresh: cell.refresh.kind }),
      cloud: cloud?.cloud,
      cloudOrigin: cloud?.origin,
      public: current.public,
      ...useOf(cell),
      ...(cell.byProxy && (await this.#proxyDescribed(path, current))),
    };
  }

  async #importSealed(
    path: string,
    cell: string,
    proof: string,
  ): Promise<SecretAnswer<{ path: string }>> {
    this.#pathOf(path);
    const sealed = v.parse(StoredSecret, JSON.parse(cell));
    const { nonce } = sealed.cell;
    // Check proof before recording nonce so an unauthenticated caller cannot burn a valid cell's nonce.
    if (
      !(await secretsEqual(proof, await hmacSha256Hex(this.#key(), JSON.stringify([path, cell]))))
    )
      throw codedError(
        "FORBIDDEN",
        `secrets.importSealed: no proof under the at-rest key for ${path}`,
      );
    // Single-use nonce; checked and recorded with no await between.
    const imported = this.ctx.storage.kv.get<string[]>("imported-nonces") || [];
    if (imported.includes(nonce))
      throw codedError(
        "FORBIDDEN",
        `secrets.importSealed: this cell of ${path} was imported once already`,
      );
    this.ctx.storage.kv.put("imported-nonces", [...imported, nonce]);
    const versionBefore = this.#version();
    let refusedProxy = false;
    try {
      let record: SecretRecord | ProxiedSecretRecord;
      let publicFields: Record<string, string> | undefined;
      try {
        record = await this.#recordOf(path, sealed.cell);
        // `public` is outside the AEAD seal, so verify every value matches the decrypted material.
        if (sealed.public) {
          if ("proxy" in record) throw new Error("a secret by proxy has no public fields");
          const given = Object.entries(sealed.public);
          publicFields = publicFieldsOf(
            record.material,
            given.map(([name]) => name),
          );
          if (given.some(([name, value]) => publicFields?.[name] !== value))
            throw new Error("a public field is not the material's");
        }
      } catch {
        throw codedError(
          "INVALID_INPUT",
          `secrets.importSealed: the cell for ${path} does not open under this stack's at-rest key, or its public fields are not those of its material`,
        );
      }
      const fact = await this.#write(path, record, {
        imported: true,
        public: publicFields,
        refusedProxy: () => (refusedProxy = true),
      });
      return { result: { path }, facts: [{ path, events: [fact] }] };
    } catch (error) {
      // Release the nonce if nothing from this import was actually stored.
      if ((this.#current()?.cell.version ?? 0) <= versionBefore || refusedProxy)
        this.ctx.storage.kv.put(
          "imported-nonces",
          (this.ctx.storage.kv.get<string[]>("imported-nonces") || []).filter((each) => each !== nonce),
        );
      throw error;
    }
  }

  async #exportSealed(
    path: string,
    proof: string,
    until: number,
  ): Promise<SecretAnswer<{ sealed: string }>> {
    this.#pathOf(path);
    const now = Date.now();
    if (!(typeof until === "number" && until > now && until <= now + EXPORT_PROOF_MS))
      throw codedError(
        "FORBIDDEN",
        `secrets.exportSealed: the proof's time for ${path} is past, or more than five minutes ahead`,
      );
    const wanted = await hmacSha256Hex(this.#key(), JSON.stringify([path, "exportSealed", until]));
    if (!(await secretsEqual(proof, wanted)))
      throw codedError(
        "FORBIDDEN",
        `secrets.exportSealed: no proof under the at-rest key for ${path}`,
      );
    const current = this.#current();
    if (!current)
      throw codedError("SECRET_NOT_SET", `secrets.exportSealed: ${path} holds no material`);
    console.info({ event: "secret.exported", path, version: current.cell.version });
    return {
      result: { sealed: JSON.stringify(current) },
      facts: [
        { path, events: [{ type: "events.iterate.com/secret/exported", payload: { path } }] },
      ],
    };
  }

  async #write(
    path: string,
    record: SecretRecord | ProxiedSecretRecord,
    {
      public: publicFields,
      imported,
      by,
      empty,
      refusedProxy,
      grant,
    }: {
      public?: Record<string, string>;
      imported?: true;
      by?: PageCaller;
      empty?: true;
      refusedProxy?: () => void;
      grant?: Omit<Completed, "version">;
    },
  ): Promise<SecretFact> {
    if ("material" in record && record.operations.includes("signStatement")) {
      if (record.refresh)
        throw codedError("INVALID_INPUT", `secrets: ${path} is made to sign, so it has no refresh`);
      const { publicKey, keyId, material } = await signingKeyOf(record.material).catch(
        (error: Error) => {
          throw codedError("INVALID_INPUT", `secrets: ${path}: ${error.message}`);
        },
      );
      record = { ...record, material };
      publicFields = { publicKey, keyId };
    }
    if ("proxy" in record && this.#rule()) {
      refusedProxy?.();
      throw codedError(
        "INVALID_INPUT",
        `secrets.set with proxy: ${path} has an approval rule, which no use by proxy can pass; clear the rule first`,
      );
    }
    if (!grant) {
      const attempt = this.ctx.storage.kv.get<PendingAttempt>("pending");
      if (this.ctx.storage.kv.get("revoked") === false ||
          this.ctx.storage.kv.get<Completed>("completed")?.revoke ||
          (attempt?.options.temporary && attempt.until > Date.now()))
        throw codedError("INVALID_INPUT", `secrets: ${path} is reserved for temporary access. Delete it and confirm revocation first.`);
      this.ctx.storage.kv.delete("revoked");
    }
    // No await between empty/proxy check and version reservation below.
    if (
      (empty || "proxy" in record) &&
      this.#version() > (this.ctx.storage.kv.get<number>("deleted-through") ?? 0)
    ) {
      if ("proxy" in record) refusedProxy?.();
      throw codedError(
        "INVALID_INPUT",
        "proxy" in record
          ? `secrets.set with proxy: ${path} is set or being set; delete it first`
          : `secrets: ${path} holds a value; delete it first`,
      );
    }
    const version = this.#version() + 1;
    if (!grant) this.ctx.storage.kv.put("version", version);
    await this.env.APPROVALS.getByName(SET).add(path);
    const cell = await this.#sealCell(path, record, version);
    if (grant) {
      // Delete, replacement and a second callback can race the seal. Publish the
      // token and its revocation details together, only for the original attempt.
      const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
      if (pending?.nonce !== grant.nonce || pending.basedOn !== this.#version() ||
          version !== pending.basedOn + 1 || pending.until <= Date.now()) {
        await this.keepListed(path);
        throw new GrantCancelled();
      }
      this.ctx.storage.kv.put("version", version);
      this.ctx.storage.kv.delete("pending");
      this.ctx.storage.kv.put<Completed>("completed", { ...grant, version });
    }
    if (version <= (this.ctx.storage.kv.get<number>("deleted-through") ?? 0)) {
      await this.keepListed(path);
      throw codedError("SECRET_NOT_SET", deletedWhileStored(path));
    }
    const current = this.#current();
    if (!current || current.cell.version < version)
      this.ctx.storage.kv.put<Current>("current", { cell, public: publicFields });
    console.info({
      event: "secret.set",
      path,
      version,
      urls: record.urls,
      imported,
      proxy: "proxy" in record ? record.proxy.url : undefined,
    });
    await this.keepListed(path);
    const fact = await this.#setFact(path, record, publicFields, imported, by, grant?.nonce);
    if (version <= (this.ctx.storage.kv.get<number>("deleted-through") ?? 0))
      throw codedError("SECRET_NOT_SET", deletedWhileStored(path));
    return fact;
  }

  // Loop until the index matches #current(), handling concurrent set/delete crossings.
  async keepListed(path: string): Promise<void> {
    this.#pathOf(path);
    const list = this.env.APPROVALS.getByName(SET);
    for (;;) {
      const set = Boolean(this.#current());
      await (set ? list.add(path) : list.remove(path));
      if (Boolean(this.#current()) === set) return;
    }
  }

  async #setFact(
    path: string,
    record: Omit<SecretRecord, "material"> | ProxiedSecretRecord,
    publicFields: Record<string, string> | undefined,
    imported?: true,
    by?: PageCaller,
    nonce?: string,
  ): Promise<SecretFact> {
    return {
      type: "events.iterate.com/secret/set",
      payload: {
        path,
        ...(nonce && { nonce }),
        urls: record.urls,
        refresh: record.refresh?.kind,
        refreshSourceSha256:
          record.refresh?.kind === "worker" ? await sha256Hex(record.refresh.source) : undefined,
        public: publicFields,
        imported,
        placement: record.placement,
        operations: record.operations,
        lendTo: record.lendTo,
        statementPaths: record.statementPaths,
        bodyFields: record.bodyFields,
        by: by ? { userId: by.userId, email: by.email } : undefined,
        proxy: "proxy" in record ? record.proxy : undefined,
      },
    };
  }

  async #sealCell(
    path: string,
    record: SecretRecord | ProxiedSecretRecord,
    version: number,
  ): Promise<SealedCell> {
    const nonce = crypto.randomUUID();
    const { urls, refresh, ...rest } = record;
    const { clear, use } =
      "proxy" in rest
        ? { clear: rest.proxy, use: { ...useOf(rest), byProxy: true as const } }
        : { clear: rest.material, use: useOf(rest) };
    const material = await encryptSecretMaterial(
      clear,
      { context: path, urls, refresh, version, nonce, use },
      this.#key(),
    );
    return { context: path, urls, refresh, version, nonce, material, ...use };
  }

  async #recordOf(path: string, cell: SealedCell): Promise<SecretRecord | ProxiedSecretRecord> {
    const material = await decryptSecretMaterial(
      cell.material,
      {
        context: path,
        urls: cell.urls,
        refresh: cell.refresh,
        version: cell.version,
        nonce: cell.nonce,
        use: { ...useOf(cell), byProxy: cell.byProxy },
      },
      this.#key(),
    );
    if (cell.byProxy)
      return { proxy: secretProxyOf(material), urls: cell.urls, refresh: null, ...useOf(cell) };
    return { material, urls: cell.urls, refresh: cell.refresh, ...useOf(cell) };
  }

  async #open(path: string, current: Current): Promise<SecretRecord> {
    if (current.cell.byProxy)
      throw new SecretRefused(`secrets: ${path} goes by proxy and holds no value here`);
    const record = await this.#opened(path, current);
    if ("proxy" in record) throw new SecretRefused(unopened(path));
    return record;
  }

  async #proxyDescribed(path: string, current: Current) {
    try {
      return { proxy: await this.#openProxy(path, current) };
    } catch {
      return {
        byProxy: true as const,
        unreadable: `${path} goes by proxy, and its cell does not open under this stack's at-rest key: set it again`,
      };
    }
  }

  async #openProxy(path: string, current: Current): Promise<SecretProxy> {
    if (this.#proxyOpened?.nonce === current.cell.nonce) return this.#proxyOpened.proxy;
    const record = await this.#opened(path, current);
    if (!("proxy" in record)) throw new SecretRefused(unopened(path));
    this.#proxyOpened = { nonce: current.cell.nonce, proxy: record.proxy };
    return record.proxy;
  }

  async #opened(path: string, current: Current) {
    const { cell } = current;
    try {
      if (cell.context !== path || cell.version > this.#version())
        throw new Error("not this secret's current cell");
      return await this.#recordOf(path, cell);
    } catch {
      throw new SecretRefused(unopened(path));
    }
  }

  // `verifyHmac` is uncounted and skips false facts so public webhooks cannot rate-limit or flood the log.
  async #operate<T>(
    path: string,
    verb: SecretOperation,
    run: (material: SecretMaterial) => Promise<T>,
  ): Promise<SecretAnswer<T> | SecretRefusal> {
    this.#pathOf(path);
    const current = this.#current();
    // Return a refusal instead of throwing so RPC hops do not log "had hung" exceptions.
    if (!current)
      return {
        refused: { code: "SECRET_NOT_SET", message: `${verb}: ${path} holds no material` },
        facts: [],
      };
    const record = await this.#open(path, current);
    const now = Date.now();
    if (now - this.#minute.start >= 60_000)
      this.#minute = { start: now, operations: 0, falseVerifications: 0 };
    const counted = verb !== "verifyHmac";
    const signs = verb === "signHmac" || verb === "signStatement" || verb === "seal";
    const refusal = !record.operations.includes(verb)
      ? {
          code: "FORBIDDEN" as const,
          message: operationRefusal(verb, path, record.operations),
        }
      : signs && this.#rule()
        ? {
            code: "FORBIDDEN" as const,
            message: `${verb}: ${path} has an approval rule, so it signs nothing here: what it signed would leave in a request that the rule does not see. Keep a key that signs in a secret with no rule.`,
          }
        : (counted && this.#minute.operations >= OPERATIONS_PER_MINUTE) ||
            (verb === "verifyEquals" &&
              this.#minute.falseVerifications >= FALSE_VERIFICATIONS_PER_MINUTE)
          ? {
              code: "FORBIDDEN" as const,
              message: `${verb}: ${path} has answered its limit for this minute (${OPERATIONS_PER_MINUTE} operations, ${FALSE_VERIFICATIONS_PER_MINUTE} wrong guesses of its value); try again after ${new Date(this.#minute.start + 60_000).toISOString()}.`,
            }
          : null;
    const factsOf = (outcome: "answered" | "refused") => [
      {
        path,
        events: [
          {
            type: "events.iterate.com/secret/operated",
            payload: { verb, outcome },
          } satisfies SecretFact,
        ],
      },
    ];
    if (refusal) {
      console.info({ event: "secret.operated", path, verb, outcome: "refused" });
      return { refused: refusal, facts: counted ? factsOf("refused") : [] };
    }
    if (counted) this.#minute.operations += 1;
    const result = await run(record.material);
    if (result === false && verb === "verifyEquals") this.#minute.falseVerifications += 1;
    console.info({ event: "secret.operated", path, verb, outcome: "answered" });
    return { result, facts: counted || result !== false ? factsOf("answered") : [] };
  }

  #verifyHmac(path: string, input: unknown) {
    const parsed = v.parse(SecretHmacVerificationInput, input);
    return this.#operate(path, "verifyHmac", async (material) =>
      verifySecretHmac(await hmacKeyOf(material, parsed), parsed),
    );
  }

  #signHmac(path: string, input: unknown) {
    const parsed = v.parse(SecretHmacSigningInput, input);
    return this.#operate(path, "signHmac", async (material) => {
      const signature = await signSecretHmac(await hmacKeyOf(material, parsed), parsed);
      if (!signature)
        throw codedError("SECRET_NOT_SET", "signHmac: this secret holds no key at that field");
      return signature;
    });
  }

  #verifyEquals(path: string, input: unknown) {
    const parsed = v.parse(
      v.object({ value: v.string(), field: v.optional(v.pipe(v.string(), v.minLength(1))) }),
      input,
    );
    return this.#operate(path, "verifyEquals", (material) => verifySecretEquals(material, parsed));
  }

  #signStatement(path: string, input: unknown) {
    const statement = v.parse(SecretStatementInput, input);
    const paths = this.#current()?.cell.statementPaths;
    if (paths && !underStatementPaths(statement.path, paths))
      throw codedError(
        "FORBIDDEN",
        `signStatement: ${path} signs statements under ${paths.join(", ")} alone, not ${statement.path}`,
      );
    return this.#operate(path, "signStatement", (material) => signedStatement(material, statement));
  }

  #seal(path: string, input: unknown) {
    const parsed = v.parse(SecretSealInput, input);
    return this.#operate(path, "seal", (material) => sealedText(material, parsed));
  }

  #unseal(path: string, input: unknown) {
    const parsed = v.parse(SecretUnsealInput, input);
    return this.#operate(path, "unseal", (material) => unsealedText(material, parsed));
  }

  async #generateSigningKey(
    path: string,
    input: unknown,
  ): Promise<SecretAnswer<{ path: string; publicKey: string; keyId: string }>> {
    this.#pathOf(path);
    const options = isRecord(input) ? input : {};
    const material = await generatedSigningMaterial();
    const { publicKey, keyId } = await signingKeyOf(material);
    const record = normalizeSecretRecord(material, {
      urls: [controlPlaneOriginOf(configOf(this.env))],
      operations: ["signStatement"],
      statementPaths: options.statementPaths,
    });
    const fact = await this.#write(path, record, { empty: true });
    if (this.#current()?.public?.keyId !== keyId)
      throw codedError(
        "SECRET_NOT_SET",
        `generateSigningKey: a later write to ${path} replaced the key before it was kept`,
      );
    return { result: { path, publicKey, keyId }, facts: [{ path, events: [fact] }] };
  }

  async meldTokenFor(
    path: string,
    input: { borrower: string; origin: string },
  ): Promise<SecretAnswer<string> | SecretRefusal> {
    this.#pathOf(path);
    const { borrower, origin } = input;
    const facts: Facts = [];
    const operated = (outcome: "answered" | "refused") => {
      console.info({ event: "secret.operated", path, verb: "meldTokenFor", borrower, outcome });
      facts.push({
        path,
        events: [
          {
            type: "events.iterate.com/secret/operated",
            payload: { verb: "meldTokenFor", outcome, borrower },
          } satisfies SecretFact,
        ],
      });
    };
    const refusedWith = (message: string): SecretRefusal => {
      operated("refused");
      return { refused: { code: "FORBIDDEN", message }, facts };
    };
    let current = this.#current();
    if (!current)
      return refusedWith(
        `secrets: ${path} holds no meld: this mind has no key, and asks ${origin} with its meld alone (iterate/simple-identity meldOAuthOptions, with ${origin} in urls)`,
      );
    if (current.cell.byProxy || this.#rule() || current.cell.operations?.includes("signStatement"))
      return refusedWith(
        `secrets: ${path} is no meld's token that another secret's request may carry (it goes by proxy, has an approval rule, or is a signing key)`,
      );
    if (!originPinned(origin, current.cell.urls))
      return refusedWith(
        `secrets: the meld ${path} is pinned to ${current.cell.urls.join(", ")}, not ${origin}: make the meld again with ${origin} in urls`,
      );
    let record = await this.#open(path, current);
    if (record.refresh && accessTokenEnded(record.material)) {
      try {
        const events = await this.#refresh(path, current.cell.nonce);
        if (events.length) facts.push({ path, events });
      } catch (error) {
        if (!(error instanceof RefreshFailed)) throw error;
        facts.push({ path, events: error.facts }, ...error.lent);
        return refusedWith(`secrets: the meld ${path} could not be refreshed: ${error.message}`);
      }
      current = this.#current();
      if (!current) return refusedWith(`secrets: ${path} was deleted`);
      record = await this.#open(path, current);
    }
    const token = secretMaterialStringOf(record.material, "accessToken");
    if (!token) return refusedWith(`secrets: ${path} holds no access token`);
    operated("answered");
    return { result: token, facts };
  }

  async #meldBearer(mind: string, url: string, lent?: Facts): Promise<string> {
    if (!isMindControlPlaneHostname(mind))
      throw new SecretRefused(
        `itx.fetch: this mind has no key and signs nothing: name the other mind by its control-plane hostname, not ${mind}, so that this mind's meld with it is found`,
      );
    const meld = meldSecretPathOf(mind);
    const answer = (await this.env.SECRET.getByName(meld).meldTokenFor(meld, {
      borrower: this.ctx.id.name || "",
      origin: new URL(url).origin,
    })) as SecretAnswer<string> | SecretRefusal;
    lent?.push(...answer.facts);
    if ("refused" in answer)
      throw new SecretRefused(answer.refused.message.replace(/^secrets: /, "itx.fetch: "));
    return answer.result;
  }

  async clientSecretFor(
    path: string,
    input: { borrower: string; origin: string; field?: string },
  ): Promise<SecretAnswer<string> | SecretRefusal> {
    this.#pathOf(path);
    const { borrower, origin } = input;
    const current = this.#current();
    if (!current)
      throw codedError(
        "INVALID_INPUT",
        `secrets: ${path} holds no secret — collect the client secret there first (itx.secrets.collectFromUser)`,
      );
    const { lendTo } = useOf(current.cell);
    const refreshOnly = refreshOnlyFieldRefusal(current.cell.refresh, path, input.field);
    const refusal = current.cell.byProxy
      ? `secrets: ${path} goes by proxy and holds no value, so it is lent to no other secret`
      : refreshOnly
        ? `secrets: ${refreshOnly}`
        : this.#rule()
          ? `secrets: ${path} has an approval rule, so it is lent to no other secret's token request`
          : current.cell.operations?.includes("signStatement")
            ? `secrets: ${path} is a signing key, so it is lent to no other secret`
            : lendTo && !lendTo.includes(borrower)
              ? lendRefusal(path, borrower, lendTo)
              : !originPinned(origin, current.cell.urls)
                ? `secrets: the secret ${path} is pinned to ${current.cell.urls.join(", ")}, not ${origin} — so it is never sent there as a client secret`
                : null;
    const outcome = refusal ? "refused" : "answered";
    console.info({ event: "secret.operated", path, verb: "clientSecretFor", borrower, outcome });
    if (refusal)
      return {
        refused: { code: "FORBIDDEN", message: refusal },
        facts: [
          {
            path,
            events: [
              {
                type: "events.iterate.com/secret/operated",
                payload: { verb: "clientSecretFor", outcome, borrower },
              } satisfies SecretFact,
            ],
          },
        ],
      };
    let record: SecretRecord;
    try {
      record = await this.#open(path, current);
    } catch (error) {
      if (!(error instanceof SecretRefused)) throw error;
      throw codedError("INVALID_INPUT", error.message.replace(/^itx\.fetch: /, "secrets: "));
    }
    const value = secretMaterialStringOf(record.material, input.field);
    if (value) return { result: value, facts: [] };
    throw codedError(
      "INVALID_INPUT",
      input.field
        ? `secrets: ${path} has no string at field "${input.field}"`
        : typeof record.material === "string"
          ? `secrets: ${path} is empty`
          : `secrets: ${path} is a JSON object: name its field, getSecret("${path}", { field: "…" })`,
    );
  }

  #brokered(
    client: CloudClientName,
    asks: "token" | "installation-token" | "ask",
    lent?: Facts,
  ) {
    if (configOf(this.env).identity === "simple")
      return brokeredByMeld(
        (mind, url) => this.#meldBearer(mind, url, lent),
        client.origin,
        client.cloud,
      );
    return brokered(
      (input) => this.env.AUTH.sign(input),
      client.origin,
      client.cloud,
      `events.iterate.com/integration/${asks}-requested`,
    );
  }

  #clientSecretOf(path: string) {
    return async (clientSecret: string, tokenEndpoint: string): Promise<string> => {
      const reference = clientSecretReferenceOf(clientSecret);
      if (!reference) return clientSecret;
      if (reference.path === path)
        throw codedError(
          "INVALID_INPUT",
          `secrets: the client secret getSecret("${reference.path}") names ${path} itself — collect the client secret into a secret of its own`,
        );
      const answer = (await this.env.SECRET.getByName(reference.path).clientSecretFor(reference.path, {
        borrower: path,
        origin: new URL(tokenEndpoint).origin,
        field: reference.field,
      })) as SecretAnswer<string> | SecretRefusal;
      if ("refused" in answer) throw new LendRefused(answer.refused.message, answer.facts);
      return answer.result;
    };
  }

  async #beginOAuth(
    path: string,
    options: unknown,
  ): Promise<SecretAnswer<{ authorizationUrl: string; nonce: string }> | SecretRefusal> {
    this.#pathOf(path);
    const config = configOf(this.env);
    const controlPlaneOrigin = controlPlaneOriginOf(config);
    const next = isRecord(options) && typeof options.next === "string" ? options.next : null;
    const nextOrigin = next && URL.canParse(next) ? new URL(next) : null;
    const mindOrigin =
      nextOrigin?.protocol === "https:" && zoneOf(config, nextOrigin.hostname)
        ? nextOrigin.origin
        : null;
    const client = isRecord(options) && isRecord(options.client) ? options.client : null;
    if (isRecord(options) && (options.meld !== undefined || options.programmatic === true) && client)
      throw codedError(
        "INVALID_INPUT",
        "secrets.beginOAuth: meld grants cannot use a Cloud client",
      );
    const origin =
      typeof client?.cloud === "string"
        ? cloudOriginOf(client.origin, "secrets.beginOAuth: client.origin")
        : null;
    const cloud = origin
      ? { ...(await cloudClientOf(origin, String(client?.cloud))), origin }
      : null;
    const normalized = normalizeSecretOAuth(
      options,
      [controlPlaneOrigin, ...(mindOrigin ? [mindOrigin] : [])],
      cloud,
      { path, from: config },
    );
    const nonce = crypto.randomUUID();
    try {
      await this.#clientSecretOf(path)(normalized.clientSecret, normalized.tokenEndpoint);
    } catch (error) {
      if (!(error instanceof LendRefused)) throw error;
      return { refused: { code: "FORBIDDEN", message: error.message }, facts: error.facts };
    }
    const { pending, authorizationUrl } = await beginSecretOAuth(normalized, {
      redirectUri: normalized.loopbackRedirectUri || cloud?.redirectUri || `${controlPlaneOrigin}${SECRET_OAUTH_CALLBACK_PATH}`,
      state: stateOf({ path, nonce }),
      nonce,
    });
    const previous = this.ctx.storage.kv.get<PendingAttempt>("pending");
    if (this.ctx.storage.kv.get("revoked") === false ||
        this.ctx.storage.kv.get<Completed>("completed")?.revoke ||
        (previous && previous.until > Date.now() && (previous.options.temporary || normalized.temporary)) ||
        (normalized.temporary && (this.#current() ||
          this.#version() > (this.ctx.storage.kv.get<number>("deleted-through") ?? 0) ||
          (this.ctx.storage.kv.get<Collecting>("collecting")?.until ?? 0) > Date.now())))
      throw codedError("INVALID_INPUT", `secrets.beginOAuth: temporary access needs an unused path. Choose a fresh path or delete ${path} and confirm revocation first.`);
    this.ctx.storage.kv.delete("revoked");
    this.ctx.storage.kv.put<PendingAttempt>("pending", {
      ...pending,
      basedOn: this.#version(),
      authorizationUrl,
    });
    return {
      result: {
        authorizationUrl: normalized.programmatic
          ? authorizationUrl
          : startLinkOf(controlPlaneOrigin, path, nonce),
        nonce,
      },
      facts: [],
    };
  }

  async oauthStartTarget(path: string, input: { nonce: string }): Promise<StartTarget | null> {
    this.#pathOf(path);
    const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
    if (
      !pending ||
      !pending.redirectUri ||
      pending.options.programmatic ||
      (pending.options.temporary && (pending.ended || this.ctx.storage.kv.get("revoked") === false)) ||
      pending.nonce !== input.nonce ||
      pending.until <= Date.now()
    )
      return null;
    const { urls, use, anyoneWithLink, straightToProvider, cloud } = pending.options;
    const callback = `${controlPlaneOriginOf(configOf(this.env))}${SECRET_OAUTH_CALLBACK_PATH}`;
    return {
      authorizationUrl: pending.authorizationUrl,
      urls,
      use,
      anyoneWithLink,
      straightToProvider,
      loopbackRedirectUri: pending.options.loopbackRedirectUri,
      temporary: pending.options.temporary,
      ...(cloud && {
        returnTo: callback,
        beginAt:
          cloud.beginEndpoint && cloud.accounts?.length
            ? `${cloud.beginEndpoint}?accounts=${cloud.accounts.join(",")}`
            : cloud.beginEndpoint,
      }),
    };
  }

  async #oauthResult(path: string, input: { nonce: string }): Promise<SecretAnswer<SecretOAuthResult>> {
    this.#pathOf(path);
    const nonce = String(input?.nonce || "");
    const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
    if (pending?.nonce === nonce && pending.redirectUri && pending.until > Date.now()) {
      if (pending.ended)
        return { result: { status: pending.ended.status, error: pending.ended.error }, facts: [] };
      return { result: { status: "pending" }, facts: [] };
    }
    const completed = this.ctx.storage.kv.get<Completed>("completed");
    if (completed?.nonce !== nonce || completed.version !== this.#version())
      return { result: { status: "unavailable" }, facts: [] };
    return { result: { status: "complete", scopes: completed.scopes, account: completed.account }, facts: [] };
  }

  async recordOAuthError(
    path: string,
    input: { nonce: string; error: string; by: PageCaller },
  ): Promise<SecretAnswer<{ status: "declined" | "failed"; next: string | null }>> {
    this.#pathOf(path);
    const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
    if (
      !pending ||
      !pending.redirectUri ||
      pending.options.programmatic ||
      (pending.options.temporary && (pending.ended || this.ctx.storage.kv.get("revoked") === false)) ||
      pending.nonce !== input.nonce ||
      pending.until <= Date.now()
    )
      throw new Error("no pending attempt matches this callback — begin again");
    if (!pending.options.anyoneWithLink && !input.by?.member)
      throw new Error("only a member of the mind, signed in, may answer this attempt");
    const error = String(input.error).slice(0, 200);
    const status = error === "access_denied" ? "declined" : "failed";
    this.ctx.storage.kv.put<PendingAttempt>("pending", {
      ...pending,
      ended: { status, error, at: Date.now() },
    });
    return {
      result: { status, next: pending.options.next },
      facts: [{ path, events: [oauthEnded(input.nonce, status, error)] }],
    };
  }

  async completeOAuth(
    path: string,
    input: {
      code: string;
      nonce: string;
      by: PageCaller;
      cloudProof?: string;
      programmatic?: boolean;
    },
  ): Promise<SecretAnswer<{ next: string | null; scopes: string[] }> | OAuthRefusal> {
    this.#pathOf(path);
    const { by } = input;
    const programmatic = input.programmatic === true;
    const pending = this.ctx.storage.kv.get<PendingAttempt>("pending");
    if (!pending || !(await secretsEqual(pending.nonce, input.nonce)) ||
        this.ctx.storage.kv.get<PendingAttempt>("pending")?.nonce !== pending.nonce)
      throw new Error("no pending attempt matches this callback — begin again");
    if (!pending.redirectUri) throw new Error("Begin a new authorization attempt");
    if (Boolean(pending.options.programmatic) !== programmatic)
      throw new Error(
        programmatic
          ? "this attempt cannot be completed via programmatic callback"
          : "this attempt cannot be completed via browser callback",
      );
    if (!programmatic && !pending.options.anyoneWithLink && !by?.member)
      throw new Error("only a member of the mind, signed in, may complete this attempt");
    if (pending.until <= Date.now()) {
      this.ctx.storage.kv.delete("pending");
      throw new Error("the attempt expired — begin again");
    }
    if (pending.basedOn !== this.#version()) {
      this.ctx.storage.kv.delete("pending");
      throw new Error("the secret was changed since this attempt began — begin again");
    }
    if (pending.options.temporary) {
      if (pending.ended || this.ctx.storage.kv.get("revoked") === false)
        throw new Error("This temporary sign-in is already in progress or has ended.");
      this.ctx.storage.kv.put("revoked", false);
    }
    let granted: string | undefined;
    let denied = false;
    let record: SecretRecord;
    try {
      record = await completeSecretOAuth(
        pending,
        input.code,
        async (exchange) => {
          const { cloud } = pending.options;
          const allowed = !!cloud || originPinned(exchange.url, pending.options.urls);
          if (!allowed)
            throw new Error(`the token endpoint ${new URL(exchange.url).origin} is outside the pin`);
          const response = await (
            cloud ? this.#brokered({ cloud: cloud.name, origin: cloud.origin }, "token") : dispatch
          )(exchange);
          denied = response.status >= 400 && response.status < 500;
          const answer: unknown = await response
            .clone()
            .json()
            .catch(() => null);
          granted = isRecord(answer) && typeof answer.scope === "string" ? answer.scope : undefined;
          return response;
        },
        this.#clientSecretOf(path),
        input.cloudProof,
      );
    } catch (error) {
      if (!pending.options.temporary) throw error;
      // A lost response may still have issued a token. Keep cleanup unconfirmed
      // unless the provider explicitly rejected the exchange.
      if (denied) this.ctx.storage.kv.delete("revoked");
      const message = denied
        ? "The provider rejected the authorization code. Request a new link."
        : "The vault received no usable token. Check the provider and revoke any grant.";
      const current = this.ctx.storage.kv.get<PendingAttempt>("pending");
      const facts: Facts = [];
      if (current?.nonce === pending.nonce) {
        this.ctx.storage.kv.put<PendingAttempt>("pending", {
          ...current,
          ended: { status: "failed", error: message, at: Date.now() },
        });
        facts.push({ path, events: [oauthEnded(pending.nonce, "failed", message)] });
      }
      return { refused: { code: "FORBIDDEN", message }, facts };
    }
    try {
      return await this.#acceptGrant(path, pending, record, granted, programmatic ? null : by);
    } catch (error) {
      // Once the version advances, the stored grant (or its delete) owns revocation.
      if (!pending.options.temporary || pending.basedOn !== this.#version()) throw error;
      return this.#refuseGrant(path, pending, pending.nonce, record, "The vault could not store the temporary grant.");
    }
  }

  async #acceptGrant(
    path: string, pending: PendingAttempt, record: SecretRecord, granted: string | undefined, by: PageCaller,
  ): Promise<SecretAnswer<{ next: string | null; scopes: string[] }> | OAuthRefusal> {
    const scopes = (granted || pending.options.scope || "").split(/[\s,]+/).filter(Boolean);
    const refuse = (words: string) =>
      this.#refuseGrant(path, pending, pending.nonce, record, words);
    const ceiling = pending.options.grantedWithin;
    const overCeiling = ceiling && grantRefusal(granted, ceiling);
    if (overCeiling && ceiling) {
      const refusal = await refuse(overCeiling);
      // Never treat the requested scopes as evidence of what the provider granted.
      if (!granted) return refusal;
      return {
        ...refusal,
        authorizationOrigin: new URL(pending.options.authorizationEndpoint).origin,
        outside: scopes.filter((scope) => !ceiling.includes(scope)),
      };
    }
    let account: { id: string; name: string | null } | undefined;
    const lookup = pending.options.account;
    if (lookup) {
      const identity = await dispatch(
        new Request(lookup.url, {
          method: lookup.method || "GET",
          headers: {
            authorization: `Bearer ${secretMaterialStringOf(record.material, "accessToken")}`,
            ...(lookup.body && {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            }),
          },
          body: lookup.body,
          redirect: "manual",
        }),
      );
      if (!identity.ok) {
        await identity.body?.cancel();
        if (pending.options.expectAccount)
          return refuse(
            `The provider did not say which account the grant is for (it answered ${identity.status}). Nothing was kept.`,
          );
        throw new Error(`the account lookup answered ${identity.status}`);
      }
      const named: unknown = await identity.json().catch(() => null);
      try {
        account = accountOf(named, lookup);
      } catch (error) {
        if (!pending.options.expectAccount) throw error;
        return refuse(
          `The provider named no one account for the grant. It must be for ${pending.options.expectAccount} alone. Nothing was kept.`,
        );
      }
    }
    const expected = pending.options.expectAccount;
    if (expected && account?.id !== expected) {
      return refuse(
        `The grant is for ${account ? `"${account.id}"` : "an account that was not named"}, and this connection is for ${expected} alone. Nothing was kept. Connect again, and choose only that account.`,
      );
    }
    const { temporary, revocationEndpoint, clientId, clientAuth, tokenEndpoint } = pending.options;
    const grant = {
      nonce: pending.nonce,
      scopes,
      account,
      ...(temporary && revocationEndpoint && {
        revoke: { clientId, clientAuth, clientSecret: "", tokenEndpoint, revocationEndpoint },
      }),
    };
    let fact: SecretFact;
    try {
      fact = await this.#write(path, record, { by, grant });
    } catch (error) {
      if (!(error instanceof GrantCancelled)) throw error;
      return refuse("The authorization was cancelled or the secret changed while the provider was answering.");
    }
    return { result: { next: pending.options.next, scopes }, facts: [{ path, events: [fact] }] };
  }

  async #refuseGrant(
    path: string,
    pending: PendingAttempt,
    nonce: string,
    record: SecretRecord,
    words: string,
  ): Promise<SecretRefusal> {
    const revoked = await this.#revoke(path, pending.options, record.material);
    if (pending.options.temporary) {
      this.ctx.storage.kv.put("revoked", revoked);
      if (!revoked) words += " Revocation was not confirmed. Revoke the grant at the provider.";
    }
    const now = this.ctx.storage.kv.get<PendingAttempt>("pending");
    const ended = now?.nonce === nonce;
    if (ended)
      this.ctx.storage.kv.put<PendingAttempt>("pending", {
        ...now,
        ended: { status: "failed", error: words, at: Date.now() },
      });
    console.info({ event: "secret.grant-refused", path, revoked });
    return {
      refused: { code: "FORBIDDEN", message: words },
      facts: [
        {
          path,
          events: [
            {
              type: "events.iterate.com/secret/grant-refused",
              payload: { nonce, reason: words, revoked },
            },
            ...(ended ? [oauthEnded(nonce, "failed", words)] : []),
          ],
        },
      ],
    };
  }

  async #revoke(
    path: string,
    options: Revoke,
    material: SecretMaterial,
  ): Promise<boolean> {
    const endpoint = options.revocationEndpoint;
    if (
      !endpoint ||
      options.cloud ||
      new URL(endpoint).origin !== new URL(options.tokenEndpoint).origin
    )
      return false;
    try {
      const clientSecret = await this.#clientSecretOf(path)(options.clientSecret, endpoint);
      let revoked = false;
      let failed = false;
      for (const hint of ["refreshToken", "accessToken"] as const) {
        const token = secretMaterialStringOf(material, hint);
        if (!token) continue;
        const response = await dispatch(
          oauthTokenRequest({
            tokenEndpoint: endpoint,
            clientId: options.clientId,
            clientSecret,
            clientAuth: options.clientAuth,
            params: {
              token,
              token_type_hint: hint === "refreshToken" ? "refresh_token" : "access_token",
            },
          }),
        ).catch(() => null);
        await response?.body?.cancel().catch(() => {});
        if (response?.ok) revoked = true;
        else failed = true;
      }
      return revoked && !failed;
    } catch (error) {
      console.info({ event: "secret.revoke-failed", path, error: String(error) });
      return false;
    }
  }

  async #collectFromUser(path: string, input: unknown): Promise<{ path: string; url: string }> {
    this.#pathOf(path);
    const collected = v.parse(CollectInput, input);
    const urls = originsOf(collected.egress.urls);
    if (urls.length === 0)
      throw new Error("itx.secrets.collectFromUser: egress.urls must name at least one URL");
    const unsafeUrl = collected.egress.urls.find((value) => {
      const url = new URL(value);
      return !["http:", "https:"].includes(url.protocol) || Boolean(url.username || url.password);
    });
    if (unsafeUrl)
      throw new Error(
        `itx.secrets.collectFromUser: egress URL ${JSON.stringify(unsafeUrl)} must be an http(s) URL without credentials`,
      );
    const nonce = crypto.randomUUID();
    this.ctx.storage.kv.put<Collecting>("collecting", {
      nonce,
      urls,
      use: secretUseOf(isRecord(input) ? input : undefined, urls),
      anyoneWithLink: collected.anyoneWithLink === true,
      description: collected.description,
      fields: collected.fields,
      ...(collected.redirectUrl && { redirectUrl: new URL(collected.redirectUrl).href }),
      until: Date.now() + COLLECT_TTL_MS,
    });
    const url = new URL("/secrets/collect", controlPlaneOriginOf(configOf(this.env)));
    url.searchParams.set("path", path);
    url.searchParams.set("nonce", nonce);
    return { path, url: url.href };
  }

  async collectionForm(path: string, input: { nonce: string }): Promise<CollectionForm | null> {
    this.#pathOf(path);
    const collecting = this.#collecting(input.nonce);
    if (!collecting) return null;
    const { urls, description, fields, redirectUrl, use, anyoneWithLink } = collecting;
    return {
      urls,
      description,
      fields,
      use,
      anyoneWithLink,
      ...(redirectUrl && { redirectOrigin: new URL(redirectUrl).origin }),
    };
  }

  async collect(
    path: string,
    input: { nonce: string; values: Record<string, string>; by: PageCaller },
  ): Promise<SecretAnswer<{ redirectUrl: string | null }>> {
    this.#pathOf(path);
    const collecting = this.#collecting(input.nonce);
    if (!collecting)
      throw new Error("this link was used already, or it lapsed — ask for a new one");
    if (!collecting.anyoneWithLink && !input.by?.member)
      throw new Error("only a member of the mind, signed in, may fill this form");
    let material: SecretMaterial;
    let publicNames: string[] = [];
    if (!collecting.fields) {
      const value = input.values.value || "";
      if (!value) throw new Error("enter the value");
      material = value;
    } else {
      const object: Record<string, string> = {};
      for (const field of collecting.fields) {
        const value = input.values[field.name] ?? "";
        if (!value) throw new Error(`enter ${field.label}`);
        if (field.pattern && !new RegExp(`^(?:${field.pattern})$`, "v").test(value))
          throw new Error(`${field.label} is not in the form it asks for`);
        object[field.name] = value;
      }
      material = object;
      publicNames = collecting.fields.filter((field) => field.public).map((field) => field.name);
    }
    const fact = await this.#write(
      path,
      { material, urls: collecting.urls, refresh: null, ...collecting.use },
      {
        public: publicNames.length ? publicFieldsOf(material, publicNames) : undefined,
        by: input.by,
      },
    );
    this.ctx.storage.kv.delete("collecting");
    return {
      result: { redirectUrl: collecting.redirectUrl || null },
      facts: [{ path, events: [fact] }],
    };
  }

  #collecting(nonce: string): Collecting | null {
    const collecting = this.ctx.storage.kv.get<Collecting>("collecting");
    return collecting?.nonce === nonce && collecting.until > Date.now() ? collecting : null;
  }

  #rule(): ApprovalRule | null {
    return this.ctx.storage.kv.get<ApprovalRule>("approval-rule") ?? null;
  }

  #setRule(path: string, rule: ApprovalRule | null) {
    if (rule) this.ctx.storage.kv.put("approval-rule", rule);
    else this.ctx.storage.kv.delete("approval-rule");
    console.info({ event: "secret.approval-rule-configured", path, rule });
  }

  #heldRows(): HeldRow[] {
    const now = Date.now();
    const cell = this.#current()?.cell;
    const canLeave = (text: string) => {
      const held = heldOfText(text);
      return leavesAsRead(held.fills, cell?.version, fieldsToFill(cell?.bodyFields, held));
    };
    const rows: HeldRow[] = [];
    for (const [key, row] of this.ctx.storage.kv.list<HeldRow>({ prefix: "held:" }))
      if (row.until > now && canLeave(row.text)) rows.push(row);
      else this.ctx.storage.kv.delete(key);
    return rows;
  }

  async refreshGrant(path: string): Promise<SecretAnswer<GrantRefresh>> {
    this.#pathOf(path);
    const current = this.#current();
    const refresh = current?.cell.refresh;
    if (
      !current ||
      refresh?.kind !== "oauth-refresh-token" ||
      !refresh.client ||
      !("cloud" in refresh.client)
    )
      return { result: { outcome: "not-a-brokered-grant" }, facts: [] };
    const last = this.ctx.storage.kv.get<number>(GRANT_REFRESHED_AT) ?? 0;
    if (Date.now() - last < GRANT_FRESH_MS) return { result: { outcome: "fresh" }, facts: [] };
    const { material } = await this.#open(path, current);
    if (!isRecord(material) || typeof material.refreshToken !== "string")
      return { result: { outcome: "not-a-brokered-grant" }, facts: [] };
    const lost: SecretFact[] = [];
    for (let tries = 1; ; tries += 1)
      try {
        const events = [...lost, ...(await this.#refresh(path, current.cell.nonce))];
        this.ctx.storage.kv.put(GRANT_REFRESHED_AT, Date.now());
        return { result: { outcome: "refreshed" }, facts: events.length ? [{ path, events }] : [] };
      } catch (error) {
        if (!(error instanceof RefreshFailed)) throw error;
        if (error.askAgain && tries < GRANT_TRIES) {
          lost.push(...error.facts);
          continue;
        }
        return {
          result: {
            outcome: "failed",
            error: error.message,
            ...(error.answerLost && { answerLost: true }),
          },
          facts: [{ path, events: [...lost, ...error.facts] }, ...error.lent],
        };
      }
  }

  async approvals(
    path: string,
  ): Promise<{ rule: ApprovalRule | null; held: HeldRow[]; bodyFields?: SecretBodyField[] }> {
    this.#pathOf(path);
    const held = this.#heldRows().filter(
      (row) => row.state === "waiting" || row.state === "approved",
    );
    return { rule: this.#rule(), held, bodyFields: this.#current()?.cell.bodyFields };
  }

  async tightenRule(
    path: string,
    input: { rule: unknown; by: { userId: string; email: string } },
  ): Promise<SecretAnswer<{ rule: ApprovalRule }>> {
    this.#pathOf(path);
    const parsed = v.safeParse(ApprovalRule, input.rule);
    if (!parsed.success)
      throw codedError("INVALID_INPUT", parsed.issues.map((i) => i.message).join("; "));
    const rule = parsed.output;
    if (this.#current()?.cell.byProxy) throw codedError("INVALID_INPUT", proxyHoldsNoRule(path));
    if (!isTightening(this.#rule(), rule))
      throw codedError(
        "FORBIDDEN",
        `the rule of ${path} would hold fewer requests than the rule it has now. That takes your key, whether the rule for mail is locked or not: go back, and press "Save with passkey" in the block of ${path}`,
      );
    this.#setRule(path, rule);
    await this.env.APPROVALS.getByName(INDEX).add(path);
    const by = { userId: input.by.userId, email: input.by.email };
    return {
      result: { rule },
      facts: [{ path, events: [{ type: RULE_CONFIGURED, payload: { rule, by } }] }],
    };
  }

  async decide(path: string, envelope: Envelope): Promise<SecretAnswer<{ error?: string }>> {
    this.#pathOf(path);
    const verified = await this.env.AUTH.verify(envelope);
    if ("refused" in verified) {
      console.info({ event: "secret.statement-refused", path, reason: verified.refused });
      return { result: { error: verified.refused }, facts: [] };
    }
    const { statement } = verified;
    const signer: Signer = {
      principal: verified.signer.principal,
      key: verified.signer.key,
      label: verified.signer.label,
      userVerified: verified.signer.userVerified,
    };
    const answer = (fact: SecretFact, error?: string) => {
      console.info({ event: fact.type.replace("events.iterate.com/secret/", "secret."), path });
      return { result: error ? { error } : {}, facts: [{ path, events: [fact] }] };
    };
    const refuse = (reason: string) =>
      answer(
        {
          type: "events.iterate.com/secret/statement-refused",
          payload: { statementType: statement.type, reason, signer },
        },
        reason,
      );
    if (statement.path !== path) return refuse(`the statement is about ${statement.path}`);
    if (!verified.signer.member)
      return refuse("only a member's key approves, rejects or changes a rule");
    if (verified.signer.userVerified === false)
      return refuse("the passkey did not check that it is you, by a PIN, a fingerprint or a face");
    if (statement.type === RULE_CONFIGURED) {
      const given = statement.payload?.rule;
      const parsed = given === null ? null : v.safeParse(ApprovalRule, given);
      if (parsed && !parsed.success) return refuse(parsed.issues.map((issue) => issue.message).join("; "));
      const rule = (parsed?.success ? parsed.output : undefined) || null;
      if (rule && this.#current()?.cell.byProxy) return refuse(proxyHoldsNoRule(path));
      this.#setRule(path, rule);
      if (rule) await this.env.APPROVALS.getByName(INDEX).add(path);
      return answer({ type: RULE_CONFIGURED, payload: { rule, signer, signed: envelope } });
    }
    if (statement.type !== APPROVED && statement.type !== REJECTED)
      return refuse(`the vault does not act on ${statement.type}`);
    const digests = statement.about || [];
    if (!digests.length) return refuse("the statement names no request");
    const live = this.#heldRows();
    const rows = digests.map((digest) => live.find((row) => row.digest === digest));
    if (rows.some((row) => row?.state !== "waiting"))
      return refuse("a request it names does not wait here");
    const reason = statement.payload?.reason;
    if (statement.type === REJECTED && (typeof reason !== "string" || !reason.trim()))
      return refuse("a rejection names its reason");
    for (const row of rows as HeldRow[])
      this.ctx.storage.kv.put<HeldRow>(`held:${row.digest}`, {
        ...row,
        state: statement.type === APPROVED ? "approved" : "rejected",
        signer,
        ...(statement.type === REJECTED && { reason: String(reason) }),
      });
    for (const digest of digests) this.#wake(digest);
    return answer(
      statement.type === APPROVED
        ? { type: APPROVED, payload: { digests, signer, signed: envelope } }
        : {
            type: REJECTED,
            payload: { digests, signer, signed: envelope, reason: String(reason) },
          },
    );
  }

  async #hold(
    path: string,
    request: Request,
    waitFor: string | null,
    facts: SecretFact[],
    fills: HeldFills | undefined,
  ): Promise<{ request: Request; digest: string; release: () => void; fills?: HeldFills }> {
    const find = (digest: string) => this.#heldRows().find((held) => held.digest === digest);
    const ended = (digest: string | null) =>
      new HeldAnswer(
        404,
        "refused",
        `itx.fetch: no request ${digest} waits with ${path}. A held request ends after a day, and one whose body the secret fills ends when the secret is given again. Send the request again.`,
      );
    let row = waitFor ? find(waitFor) : await this.#rowOf(path, request, facts, fills);
    if (!row) throw ended(waitFor);
    const { digest, text } = row;
    const key = `held:${digest}`;
    if (row.state === "waiting") {
      await this.#settled(digest, HOLD_MS);
      row = find(digest);
      if (!row) throw ended(digest);
    }
    if (row.state === "sent") throw sentBefore(digest);
    if (row.state === "rejected")
      throw new HeldAnswer(
        403,
        "rejected",
        `itx.fetch: ${row.signer?.principal.email || row.signer?.principal.actor || "a member"} rejected this request (${digest}): ${row.reason}`,
      );
    if (row.state === "waiting") {
      console.info({ event: "secret.hold-expired", path, digest });
      facts.push({ type: "events.iterate.com/secret/hold-expired", payload: { digest } });
      throw new HeldAnswer(
        403,
        "waiting",
        `itx.fetch: this request with ${path} waits for a member's approval (${digest}), at /secrets/approvals?digest=${digest} on the platform's origin. Once it is approved, send the same request again: it goes then.`,
      );
    }
    const release = () => {
      // no await from here to the dispatch: the mark and the send are one step
      const now = this.ctx.storage.kv.get<HeldRow>(key);
      if (now?.state !== "approved") throw sentBefore(digest);
      this.ctx.storage.kv.put<HeldRow>(key, { ...now, state: "sent" });
    };
    return { request: requestOfText(text), digest, release, fills: fillsOfText(text) };
  }

  async #rowOf(
    path: string,
    request: Request,
    facts: SecretFact[],
    fills: HeldFills | undefined,
  ): Promise<HeldRow> {
    if (Number(request.headers.get("content-length") || 0) > HELD_BODY_LIMIT)
      throw new HeldAnswer(413, "refused", tooLarge(path));
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > HELD_BODY_LIMIT) throw new HeldAnswer(413, "refused", tooLarge(path));
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new HeldAnswer(
        415,
        "refused",
        `itx.fetch: a request with ${path} waits for approval, and its body must be text (UTF-8)`,
      );
    }
    const text = requestText({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body,
      fills,
    });
    const digest = await sha256Hex(text);
    const rows = this.#heldRows();
    const kept = rows.find((held) => held.digest === digest);
    if (kept) return kept;
    if (rows.filter((held) => held.state === "waiting").length >= MAX_WAITING)
      throw new HeldAnswer(
        429,
        "refused",
        `itx.fetch: ${MAX_WAITING} requests with ${path} wait for approval already; approve or reject some first`,
      );
    const now = Date.now();
    const from = claimedOrigin(request.headers.get(ITERATE_CAUSE_HEADER));
    this.ctx.storage.kv.put<HeldRow>(`held:${digest}`, {
      digest,
      text,
      at: now,
      until: now + HELD_ROW_MS,
      from,
      state: "waiting",
    });
    const shown = { method: request.method, url: request.url, bodyStart: body.slice(0, 500) };
    console.info({
      event: "secret.approval-requested",
      path,
      digest,
      method: shown.method,
      url: shown.url,
      from,
    });
    facts.push({
      type: "events.iterate.com/secret/approval-requested",
      payload: { digest, ...shown, from },
    });
    await this.env.APPROVALS.getByName(INDEX).add(path);
    throw new HeldAnswer(202, "held", JSON.stringify({ digest }));
  }

  #settled(digest: string, ms: number): Promise<void> {
    return new Promise((settle) => {
      const waiters = this.#waiting.get(digest) ?? new Set();
      this.#waiting.set(digest, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        settle();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }

  #wake(digest: string) {
    for (const done of [...(this.#waiting.get(digest) ?? [])]) done();
    this.#waiting.delete(digest);
  }

  /** ONE FRAME OF A WEBSOCKET THAT ASKED FOR ITS FRAMES TO BE FILLED (`SECRET_FRAMES_HEADER`), sent
   *  by its caller to `url`, filled at the fields this secret's `bodyFields` name for a GET to that
   *  URL, as a JSON body is. Only the vault's own relay calls it (./frame-relay.ts). Each call reads
   *  the secret as it is now: one set again, given a rule or deleted since the socket opened fills
   *  by its new terms, or not at all. A refusal is an answer, so no RPC hop logs it as a failure. */
  async fillFrame(path: string, url: string, frame: string): Promise<FrameFill> {
    try {
      this.#pathOf(path);
      if (this.#rule()) throw new SecretRefused(noWebSocket(path));
      const current = this.#current();
      if (!current) throw new SecretRefused(`itx.fetch: no stored mind secret ${path}`);
      if (current.cell.byProxy) throw new SecretRefused(framesByProxy(path));
      const record = await this.#open(path, current);
      if (!originPinned(url, record.urls)) throw pinRefusal(path, url, record.urls);
      const fields = fieldsToFill(record.bodyFields, {
        method: "GET",
        url,
        headers: new Headers(),
      });
      if (!fields.length) throw new SecretRefused(framesUndeclared(path, url));
      let places: ReturnType<typeof bodyToFill>;
      try {
        places = bodyToFill(new Headers({ "content-type": "application/json" }), frame, fields);
      } catch {
        throw new SecretRefused(
          `itx.fetch: a frame of this socket names a secret, which goes only as the whole string at ${fields.join(" or ")} of a JSON frame`,
        );
      }
      const resolve = (named: string, field: string | undefined) => {
        if (named !== path)
          throw new SecretRefused(
            `itx.fetch: getSecret(${JSON.stringify(named)}) does not belong to the secret ${path}`,
          );
        const refreshOnly = refreshOnlyFieldRefusal(record.refresh, path, field);
        if (refreshOnly) throw new SecretRefused(`itx.fetch: ${refreshOnly}`);
        return record.material;
      };
      for (const { match, set } of places.places)
        set(await secretValueOf(match, "a frame of the WebSocket", url, resolve));
      console.info({ event: "secret.used", path, method: "GET", url, inFrame: true });
      return { frame: places.written() };
    } catch (error) {
      if (error instanceof SecretRefused) return { refused: error.message };
      throw error;
    }
  }

  override async fetch(incoming: Request): Promise<Response> {
    const path = this.#pathOf(incoming.headers.get(SECRET_USE_HEADER) ?? "");
    const headers = new Headers(incoming.headers);
    headers.delete(SECRET_USE_HEADER);
    const waitFor = headers.get(SECRET_HELD_HEADER);
    headers.delete(SECRET_HELD_HEADER);
    const frames = headers.get(SECRET_FRAMES_HEADER);
    headers.delete(SECRET_FRAMES_HEADER);
    let request = new Request(incoming, { headers });
    const facts: SecretFact[] = [];
    const lent: Facts = [];
    const substituted = new Set<string>();
    let bodyFilled = false;
    let dispatched = false;
    const answered = (response: Response, own?: VaultAnswerKind, fillsFrames?: boolean) =>
      answerOf(response, [{ path, events: facts }, ...lent], substituted, own, fillsFrames);
    const stack = this.#stackSecret(path);
    const askFor = (sent: Request) => {
      const connected = stack ? undefined : this.#current()?.cell.refresh;
      return askOf(
        sent,
        connected?.kind === "oauth-refresh-token" && connected.client && "cloud" in connected.client
          ? connected.client
          : undefined,
      );
    };
    let held: { digest: string; release?: () => void; fills?: HeldFills } | undefined;
    let body: string | null = null;
    const upgrades = upgradesOf(request);
    let proxied: string | undefined;
    let unread: Request | undefined;
    let retry: Request | null = null;
    const read = async (): Promise<
      | { nonce: string; version: number; record: SecretRecord }
      | { nonce: string; proxy: SecretProxy; proxied: string }
      | null
    > => {
      proxied = undefined;
      const current = stack ? undefined : this.#current();
      const held = stack
        ? "record" in stack && {
            nonce: STACK_NONCE,
            urls: stack.record.urls,
            open: async () => stack.record,
          }
        : current && {
            nonce: current.cell.nonce,
            urls: current.cell.urls,
            open: () => this.#open(path, current),
          };
      if (!held) return null;
      if (!originPinned(request.url, held.urls)) throw pinRefusal(path, request.url, held.urls);
      if (current?.cell.byProxy) {
        if (secretPathsIn(request.url).length)
          throw new SecretRefused(
            `itx.fetch: ${path} goes by proxy, so its placeholder sits in a header alone: in the URL it would go to the proxy`,
          );
        const target = new URL(request.url);
        if (target.hostname.split(".").some((label) => label === "" || label === ".."))
          throw new SecretRefused(
            `itx.fetch: ${path} goes by proxy, and ${target.hostname} is no host to send it to`,
          );
        if (target.username || target.password)
          throw new SecretRefused(
            `itx.fetch: ${path} goes by proxy, and a use by proxy takes no credentials in its URL: send them in a header`,
          );
        const proxy = await this.#openProxy(path, current);
        proxied = proxiedUrlOf(proxy, target);
        return { nonce: current.cell.nonce, proxy, proxied };
      }
      const record = await held.open();
      if (record.operations.includes("signStatement"))
        throw new SecretRefused(
          `itx.fetch: the secret ${path} is a signing key: it signs (signStatement) and is never sent`,
        );
      if (record.placement === "header" && secretPathsIn(request.url).length)
        throw new SecretRefused(placementRefusal(path));
      return { nonce: held.nonce, version: current?.cell.version ?? 0, record };
    };
    const readValue = async () => {
      const stored = await read();
      if (stored && "proxy" in stored)
        throw new SecretRefused(`itx.fetch: ${path} went by proxy while it was being sent`);
      return stored;
    };
    const usedFact = (status: number): SecretFact => ({
      type: "events.iterate.com/secret/used",
      payload: {
        method: request.method,
        url: request.url,
        status,
        ...(held && { digest: held.digest }),
        proxy: proxied,
        ...(bodyFilled && dispatched && { inBody: true as const }),
      },
    });
    const send = async (outbound: Request, retried: boolean, nonce?: string) => {
      // No await from here to dispatch: re-check rules/nonce atomically before releasing.
      if (nonce && this.#current()?.cell.nonce !== nonce)
        throw new HeldAnswer(
          409,
          "refused",
          `itx.fetch: ${path} was set again while this request was being signed for its proxy; send it again`,
        );
      const ruleNow = this.#rule();
      if (ruleNow && upgradesOf(outbound)) throw new SecretRefused(noWebSocket(path));
      if (ruleNow && JSON.stringify(methodsOf(outbound)) !== JSON.stringify(methodsOf(request)))
        throw new SecretRefused(noPlaceholder(path, "a header that names another method"));
      if (
        !held &&
        ruleNow &&
        (bodyFilled || ruleMatches(ruleNow, methodsOf(request), request.url, body))
      )
        throw new HeldAnswer(
          409,
          "refused",
          `itx.fetch: ${path} got an approval rule that holds this request while it was being sent; send it again`,
        );
      held?.release?.();
      if (held) held.release = undefined;
      console.info({
        event: "secret.used",
        path,
        method: request.method,
        url: request.url,
        retried,
        ...(held && { digest: held.digest }),
        proxy: proxied,
        ...(bodyFilled && { inBody: true }),
      });
      dispatched = true;
      const response = await dispatch(outbound, nonce ? "the secret proxy" : undefined);
      facts.push(usedFact(response.status));
      return response;
    };
    try {
      unread = request;
      let ask = askFor(request);
      let stored = ask ? null : await read();
      let fills: HeldFills | undefined;
      if (frames !== null) framesRefusal(path, frames, request, upgrades, stored, ask);
      const fillable =
        stored && "record" in stored && !waitFor && !upgrades
          ? fieldsToFill(stored.record.bodyFields, request)
          : [];
      if (stored && "record" in stored && fillable.length) {
        const checked = bodyToFill(
          request.headers,
          await textOf(request.body),
          fillable,
          fillsForm(stored.record.bodyFields, request),
        );
        fills = { fields: checked.places.map(({ field }) => field), version: stored.version };
        const typed = new Headers(request.headers);
        typed.set("content-type", checked.type);
        request = new Request(request, { headers: typed, body: checked.written() });
        unread = request;
        stored = await read();
        if (!stored || !("record" in stored) || stored.version !== fills.version)
          throw new HeldAnswer(409, "refused", givenAgain(path));
      }
      const rule = this.#rule();
      if (stored && "proxy" in stored && (rule || waitFor))
        throw new SecretRefused(`itx.fetch: ${proxyHoldsNoRule(path)}`);
      if (rule && upgrades) throw new SecretRefused(noWebSocket(path));
      const filled =
        rule &&
        ["upgrade", ...METHOD_HEADERS].find((name) =>
          headerNamesASecret(request.headers.get(name) || ""),
        );
      if (filled) throw new SecretRefused(noPlaceholder(path, `its ${filled} header`));
      if (
        (stored || ask) &&
        !waitFor &&
        !fills &&
        rule?.jsonStrings &&
        ruleNames(rule, methodsOf(request), request.url)
      )
        body = await bodyTextOf(request);
      if (
        (stored || ask) &&
        (waitFor || (rule && (fills || ruleMatches(rule, methodsOf(request), request.url, body))))
      ) {
        const approved = await this.#hold(path, request, waitFor, facts, fills);
        held = { digest: approved.digest, release: approved.release, fills: approved.fills };
        request = approved.request;
        unread = request;
        ask = askFor(request);
        stored = ask ? null : await read();
        if (stored && "proxy" in stored)
          throw new SecretRefused(`itx.fetch: ${proxyHoldsNoRule(path)}`);
      }
      if (stored && "proxy" in stored) {
        unread = await this.#byProxy(request, stored.proxy, stored.proxied, upgrades, lent);
        substituted.add(unread.headers.get(ITERATE_STATEMENT_HEADER) ?? "");
        if (configOf(this.env).identity === "simple")
          substituted.add(bearerOf(unread.headers.get("authorization")));
        return answered(await send(unread, false, stored.nonce));
      }
      if (ask) {
        if (held?.fills) throw new HeldAnswer(409, "refused", givenAgain(path));
        const bare = new Headers(request.headers);
        for (const [name, value] of request.headers)
          if (headerNamesASecret(value)) bare.delete(name);
        // No await between release and dispatch.
        held?.release?.();
        if (held) held.release = undefined;
        console.info({
          event: "secret.used",
          path,
          method: request.method,
          url: request.url,
          ...(held && { digest: held.digest }),
        });
        const response = await this.#brokered(
          ask,
          "ask",
          lent,
        )(new Request(request, { headers: bare }));
        facts.push(usedFact(response.status));
        return answered(response);
      }
      let valued = stored;
      const resolve = (named: string, field: string | undefined) => {
        if (named !== path)
          throw new SecretRefused(
            `itx.fetch: getSecret(${JSON.stringify(named)}) does not belong to the secret ${path}`,
          );
        const refreshOnly = valued && refreshOnlyFieldRefusal(valued.record.refresh, path, field);
        if (refreshOnly) throw new SecretRefused(`itx.fetch: ${refreshOnly}`);
        return valued?.record.material || null;
      };
      retry = valued?.record.refresh ? (request.clone() as unknown as Request) : null;
      const refreshed = async () => {
        try {
          facts.push(...(await this.#refresh(path, valued!.nonce)));
          return null;
        } catch (cause) {
          if (cause instanceof RefreshFailed) {
            facts.push(...cause.facts);
            lent.push(...cause.lent);
          }
          return cause instanceof Error ? cause : new Error(String(cause));
        }
      };
      let refreshFailed = false;
      if (retry && valued && accessTokenEnded(valued.record.material)) {
        refreshFailed = Boolean(await refreshed());
        valued = await readValue();
      }
      for (let attempt = 0; ; attempt += 1) {
        const last = attempt > 0 || !retry || !valued || refreshFailed;
        let outbound: Request;
        try {
          let written = attempt ? retry! : request;
          const toFill = upgrades ? [] : fieldsToFill(valued?.record.bodyFields, request);
          if (!leavesAsRead(held ? held.fills : fills, valued?.version, toFill))
            throw new HeldAnswer(409, "refused", givenAgain(path));
          if (toFill.length) {
            written = await withBodyFilled(
              written,
              toFill,
              resolve,
              fillsForm(valued?.record.bodyFields, request),
            );
            bodyFilled = true;
          }
          outbound = await substituteMindSecrets(written, resolve, substituted);
        } catch (error) {
          if (!(error instanceof SecretRefused) || !error.mintable || last) throw error;
          const failed = await refreshed();
          if (failed)
            throw new RefreshFailedRefusal(
              `${error.message}; the refresh failed: ${failed.message}`,
            );
          valued = await readValue();
          continue;
        }
        unread = outbound;
        const response = await send(outbound, attempt > 0);
        const starts = !last && this.#startsRefresh(response.status, valued?.record.refresh);
        if (!starts || (await refreshed())) return answered(response, undefined, frames !== null);
        await response.body?.cancel();
        valued = await readValue();
      }
    } catch (error) {
      if (!(error instanceof SecretRefused) && !(error instanceof HeldAnswer)) throw error;
      const status =
        error instanceof HeldAnswer
          ? error.status
          : error instanceof RefreshFailedRefusal
            ? 502
            : 403;
      held = undefined;
      // Only await stream cancels when there is no tee'd copy or both halves are cancelled here.
      const unreadBodies = [unread, retry].flatMap(
        (left) => (left && !left.bodyUsed && left.body) || [],
      );
      const cancels = Promise.allSettled(unreadBodies.map((left) => left.cancel()));
      if (!retry || unreadBodies.length === 2) await cancels;
      console.info({
        event: "secret.used",
        path,
        method: request.method,
        url: request.url,
        status,
        proxy: proxied,
      });
      facts.push(usedFact(status));
      const kind = error instanceof HeldAnswer ? error.kind : "refused";
      return answered(
        kind === "held"
          ? new Response(error.message, { status, headers: { "content-type": "application/json" } })
          : new Response(`${error.message}\n`, { status }),
        kind,
      );
    }
  }

  #statementFor(mind: string, method: string, proxied: string): Promise<string> {
    const unsigned = (error: unknown) => {
      reportIssue("secret-proxy.statement-unsigned", error, { mind });
      return new HeldAnswer(
        503,
        "refused",
        `itx.fetch: the request to the secret proxy of ${mind} could not be signed now: ${error instanceof Error ? error.message : String(error)}`,
      );
    };
    const sign = (input: Parameters<Env["AUTH"]["sign"]>[0]) =>
      this.env.AUTH.sign(input).catch((error: unknown) => {
        throw unsigned(error);
      });
    const from = configOf(this.env).controlPlaneHostname;
    return this.#statements(sign, { from, mind, method, url: proxied }).catch((error: unknown) => {
      if (error instanceof HeldAnswer) throw error;
      if (errorCode(error) === "INVALID_INPUT")
        throw new HeldAnswer(
          414,
          "refused",
          error instanceof Error ? error.message : String(error),
        );
      throw unsigned(error);
    });
  }

  async #byProxy(
    request: Request,
    proxy: SecretProxy,
    proxied: string,
    upgrades: boolean,
    lent: Facts,
  ) {
    const headers = signedRequestHeaders(request.headers);
    for (const [name, value] of request.headers)
      if (headerNamesASecret(value)) headers.delete(name);
    if (configOf(this.env).identity === "simple") {
      if (headers.has("authorization"))
        throw new SecretRefused(
          "itx.fetch: a use by proxy of a mind with no key carries this mind's meld in the authorization header: send no credential of your own there",
        );
      headers.set(
        "authorization",
        `Bearer ${await this.#meldBearer(proxy.mind, proxied, lent)}`,
      );
    } else
      headers.set(
        ITERATE_STATEMENT_HEADER,
        await this.#statementFor(proxy.mind, request.method, proxied),
      );
    const bodyless = request.method === "GET" || request.method === "HEAD";
    return new Request(proxied, {
      method: request.method,
      headers,
      body: bodyless ? null : request.body,
      // Omit signal on WebSocket upgrades so the socket can outlive the handshake.
      signal: upgrades ? undefined : request.signal,
      // Node/undici requires duplex for streamed bodies; RequestInit omits it.
      duplex: "half",
    } as RequestInit);
  }

  #startsRefresh(status: number, refresh: SecretRefresh | null | undefined): boolean {
    if (status === 401) return true;
    if (!refresh?.statuses?.includes(status)) return false;
    const last = this.ctx.storage.kv.get<number>(STATUS_REFRESH_AT) ?? 0;
    if (Date.now() - last < STATUS_REFRESH_MS) return false;
    this.ctx.storage.kv.put(STATUS_REFRESH_AT, Date.now());
    return true;
  }

  #refresh(path: string, nonce: string): Promise<SecretFact[]> {
    const inFlight = this.#refreshing;
    if (inFlight?.nonce === nonce) return inFlight.promise.then(() => []);
    const previous = inFlight?.promise.catch(() => {}) ?? Promise.resolve();
    const promise = previous
      .then(() => this.#doRefresh(path, nonce))
      .finally(() => {
        if (this.#refreshing?.promise === promise) this.#refreshing = undefined;
      });
    this.#refreshing = { nonce, promise };
    return promise;
  }

  // Nonce fences stale refreshes from overwriting a newer write.
  async #doRefresh(path: string, nonce: string): Promise<SecretFact[]> {
    const current = this.#current();
    if (current?.cell.nonce !== nonce) return [];
    const record = await this.#open(path, current);
    const { refresh, urls } = record;
    if (!refresh) throw new Error("no refresh strategy");
    const pinnedDispatch = (exchange: Request) => {
      if (!originPinned(exchange.url, urls))
        throw new Error(`the exchange endpoint ${new URL(exchange.url).origin} is outside the pin`);
      console.info({ event: "secret.refresh-request", path, url: new URL(exchange.url).origin });
      return dispatch(exchange);
    };
    let next: Record<string, unknown>;
    try {
      if (refresh.kind === "github-app-installation")
        next = {
          ...(isRecord(record.material) && record.material),
          accessToken: await this.#githubInstallationToken(path, refresh, record, pinnedDispatch),
        };
      else if (refresh.kind === "worker")
        next = await runExchangeCode({
          loader: this.env.LOADER,
          pinnedOutbound: (
            this.ctx.exports as unknown as {
              PinnedOutbound: (options: { props: { urls: string[] } }) => Fetcher;
            }
          ).PinnedOutbound({ props: { urls } }),
          context: path,
          urls,
          source: refresh.source,
          material: record.material,
        });
      else
        next = await refreshSecretMaterial(
          refresh,
          record.material,
          refresh.client && "cloud" in refresh.client
            ? this.#brokered(refresh.client, "token")
            : pinnedDispatch,
          this.#clientSecretOf(path),
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const answerLost = error instanceof RefreshUnanswered;
      console.info({ event: "secret.refreshed", path, ok: false, answerLost, error: message });
      throw new RefreshFailed(
        message,
        [
          {
            type: "events.iterate.com/secret/refreshed",
            payload: { kind: refresh.kind, ok: false, error: message, answerLost },
          },
        ],
        error instanceof LendRefused ? error.facts : [],
        answerLost ? error : undefined,
      );
    }
    const before = this.#current();
    if (before?.cell.nonce !== nonce) return [];
    const cell = await this.#sealCell(path, { ...record, material: next }, before.cell.version);
    const now = this.#current();
    if (now?.cell.nonce !== nonce) return [];
    this.ctx.storage.kv.put<Current>("current", { ...now, cell });
    console.info({ event: "secret.refreshed", path, ok: true, version: cell.version });
    return [
      {
        type: "events.iterate.com/secret/refreshed",
        payload: { kind: refresh.kind, ok: true },
      },
    ];
  }

  async #githubInstallationToken(
    path: string,
    refresh: Extract<SecretRefresh, { kind: "github-app-installation" }>,
    record: SecretRecord,
    pinnedDispatch: (request: Request) => Promise<Response>,
  ): Promise<string> {
    if ("cloud" in refresh.client) {
      const { cloud, origin } = refresh.client;
      const client = await cloudClientOf(origin, cloud);
      const { installationTokenEndpoint } = client;
      if (!installationTokenEndpoint) throw new Error(`${refresh.kind}: ${cloud} is no GitHub App`);
      const refusal = cloudPinRefusal(record.urls, client);
      if (refusal) throw new Error(`${refresh.kind}: ${refusal}`);
      const minted = await this.#brokered(
        refresh.client,
        "installation-token",
      )(
        new Request(installationTokenEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ installationId: refresh.installationId }),
        }),
      );
      const answer: unknown = await minted.json().catch(() => null);
      if (!minted.ok || !isRecord(answer) || typeof answer.token !== "string" || !answer.token)
        throw new Error(`${refresh.kind}: the Cloud answered ${minted.status} with no token`);
      return answer.token;
    }
    const material = v.safeParse(REFRESH_READS[refresh.kind], record.material);
    if (!material.success)
      throw new Error(`${refresh.kind}: the secret's material holds no "appId" and "privateKey"`);
    const clientSecretOf = this.#clientSecretOf(path);
    const app = {
      appId: await clientSecretOf(material.output.appId, refresh.apiOrigin),
      privateKey: await clientSecretOf(material.output.privateKey, refresh.apiOrigin),
    };
    const jwt = await githubAppJwt(app.appId, app.privateKey);
    const response = await pinnedDispatch(
      new Request(
        `${refresh.apiOrigin}/app/installations/${encodeURIComponent(refresh.installationId)}/access_tokens`,
        {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${jwt}`,
            "user-agent": "iterate",
          },
        },
      ),
    );
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(data) || typeof data.token !== "string" || !data.token)
      throw new Error(`${refresh.kind}: GitHub answered ${response.status} with no token`);
    return data.token;
  }
}

function claimedOrigin(cause: string | null): string | undefined {
  if (!cause) return undefined;
  try {
    const { parent, chain } = JSON.parse(cause) as { parent?: unknown; chain?: unknown };
    if (typeof parent === "string") return parent.slice(0, 200);
    if (typeof chain === "string")
      return chain
        .replace(/^.*? with /, "")
        .replace(/ ~\S+$/, "")
        .slice(0, 200);
  } catch {
    // ignore non-JSON cause
  }
  return cause.slice(0, 200);
}

const sentBefore = (digest: string) =>
  new HeldAnswer(
    409,
    "sent-before",
    `itx.fetch: this request (${digest}) was approved and sent once already; identical bytes are sent once`,
  );

const proxiedUrlOf = (proxy: SecretProxy, target: URL) => {
  const written = new URL(target);
  written.hash = "";
  const rest = written.href.slice(written.origin.length);
  return new URL(`${proxy.url}/${written.host}${rest}`).href;
};

const proxyHoldsNoRule = (path: string) =>
  `${path} goes by proxy, so no approval rule holds it here: the mind that holds its key holds its requests`;

const unopened = (path: string) =>
  `itx.fetch: the stored material of ${path} cannot be opened (another key, or another secret's record) — set the secret again`;

const tooLarge = (path: string) =>
  `itx.fetch: a request with ${path} waits for approval, and its body may be at most ${HELD_BODY_LIMIT / 1024 / 1024} MiB`;

const upgradesOf = (request: { headers: Headers }) =>
  request.headers.get("upgrade")?.toLowerCase() === "websocket";

const framesByProxy = (path: string) =>
  `itx.fetch: ${path} goes by proxy, so its value never reaches this mind and fills no frame`;

const framesUndeclared = (path: string, url: string) =>
  `itx.fetch: ${path} fills no frame of a socket to ${url}: set it with bodyFields: [{ method: "GET", url: "${url}", field }]`;

/** WHETHER AN UPGRADE MAY ASK FOR ITS FRAMES TO BE FILLED: it names this secret alone, as the
 *  header's whole value, and the secret holds a value here whose bodyFields name a GET to its URL,
 *  or goes by proxy, which fills them. */
function framesRefusal(
  path: string,
  named: string,
  request: Request,
  upgrades: boolean,
  stored: { record: SecretRecord } | { proxy: SecretProxy } | null,
  ask: unknown,
): void {
  const header = `the ${SECRET_FRAMES_HEADER} header`;
  if (!upgrades) throw new SecretRefused(`itx.fetch: ${header} goes on a WebSocket upgrade alone`);
  if (named !== placeholderOf(path, undefined))
    throw new SecretRefused(
      `itx.fetch: ${header} is the placeholder ${placeholderOf(path, undefined)} alone`,
    );
  if (ask) throw new SecretRefused(framesByProxy(path));
  if (!stored) throw new SecretRefused(`itx.fetch: no stored mind secret ${path}`);
  // The proxy holds the value, so its frames are the proxy's to fill: they go to it as written.
  if ("proxy" in stored) return;
  if (!fieldsToFill(stored.record.bodyFields, request).length)
    throw new SecretRefused(framesUndeclared(path, request.url.split("#")[0] ?? request.url));
}

const noWebSocket = (path: string) =>
  `itx.fetch: ${path} has an approval rule, so it opens no WebSocket`;

const noPlaceholder = (path: string, where: string) =>
  `itx.fetch: ${path} has an approval rule, which reads a request as it is written: ${where} takes no placeholder`;

const givenAgain = (path: string) =>
  `itx.fetch: ${path} was given again or deleted since this request arrived, and its value goes into this request's body; send the request again`;

const bearerOf = (authorization: string | null) => authorization?.replace(/^Bearer /, "") ?? "";

// Strip any upstream VAULT_ANSWER_HEADER; preserve WebSocket on 101.
function answerOf(
  response: Response,
  facts: Facts,
  secrets: ReadonlySet<string>,
  own?: VaultAnswerKind,
  fillsFrames?: boolean,
): Response {
  const headers = new Headers(response.headers);
  // SECRET_FRAMES_HEADER on the answer tells the vault's entry to relay the socket and fill its
  // frames (../rpc.ts `SecretUse`): only the vault sets it, never a service.
  const marksFrames = Boolean(fillsFrames && response.status === 101 && response.webSocket);
  let changed =
    response.headers.has(VAULT_ANSWER_HEADER) ||
    response.headers.has(SECRET_FRAMES_HEADER) ||
    Boolean(own) ||
    marksFrames;
  headers.delete(VAULT_ANSWER_HEADER);
  headers.delete(SECRET_FRAMES_HEADER);
  if (own) headers.set(VAULT_ANSWER_HEADER, own);
  if (marksFrames) headers.set(SECRET_FRAMES_HEADER, "fill");
  for (const [name, value] of response.headers) {
    if (name === VAULT_ANSWER_HEADER || name === SECRET_FRAMES_HEADER) continue;
    let clean = value;
    for (const secret of secrets)
      // Skip short secrets so ordinary header tokens/dates are not redacted.
      if (secret.length >= 8)
        for (const spelling of [secret, encodeURIComponent(secret)])
          clean = clean.replaceAll(spelling, "[redacted]");
    if (clean !== value) {
      headers.set(name, clean);
      changed = true;
    }
  }
  const answer = !changed
    ? response
    : response.webSocket
      ? new Response(null, { status: 101, webSocket: response.webSocket, headers })
      : new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
  return withFacts(
    answer,
    facts.filter(({ events }) => events.length),
  );
}

const UPSTREAM_ANSWER_MS = 50_000;

// Never follow redirects (could leak secret to another origin) or quote the raw error (may quote URL).
const dispatch = async (request: Request, place = "the pinned host"): Promise<Response> => {
  const { origin } = new URL(request.url);
  let overdue: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchLeavingTheStack(env, request, { redirect: "manual" }),
      new Promise<Response>((answer) => {
        overdue = setTimeout(
          () =>
            answer(
              new Response(
                `itx.fetch: ${place} ${origin} sent no answer within ${String(UPSTREAM_ANSWER_MS / 1000)} s\n`,
                { status: 504 },
              ),
            ),
          UPSTREAM_ANSWER_MS,
        );
      }),
    ]);
  } catch (error) {
    console.error({ event: "secret.send-failed", origin, code: errorCode(error) });
    const unreachable = `itx.fetch: ${place} ${origin} could not be reached`;
    throw place === "the pinned host"
      ? new SecretRefused(unreachable)
      : new HeldAnswer(502, "refused", unreachable);
  } finally {
    clearTimeout(overdue);
  }
};

function oauthEnded(nonce: string, status: "declined" | "failed", error: string): SecretFact {
  return { type: "events.iterate.com/secret/oauth-ended", payload: { nonce, status, error } };
}
