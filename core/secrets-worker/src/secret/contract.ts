import * as v from "valibot";
import {
  SECRET_OPERATIONS,
  type SecretBodyField,
  type SecretOperation,
  type SecretRefresh,
} from "iterate/api";
import type { Principal } from "iterate/principal";
import type { Envelope } from "iterate/signed";
import type { ApprovalRule } from "../approval.ts";

export const SecretRefreshKind = v.picklist([
  "oauth-refresh-token",
  "github-app-installation",
  "worker",
] satisfies SecretRefresh["kind"][]);
export type SecretRefreshKind = v.InferOutput<typeof SecretRefreshKind>;

const CloudClientName = v.strictObject({
  cloud: v.pipe(v.string(), v.minLength(1)),
  origin: v.pipe(
    v.string(),
    v.url(),
    v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
    v.check((url) => URL.parse(url)?.origin === url, "an origin, with no path"),
  ),
});
const statuses = v.optional(v.pipe(v.array(v.pipe(v.number(), v.safeInteger())), v.minLength(1)));
const StoredRefresh: v.GenericSchema<unknown, SecretRefresh> = v.union([
  v.strictObject({
    kind: v.literal("oauth-refresh-token"),
    tokenEndpoint: v.pipe(
      v.string(),
      v.url(),
      v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
    ),
    clientAuth: v.picklist(["client_secret_basic", "client_secret_post", "none"]),
    resource: v.optional(v.pipe(v.string(), v.minLength(1))),
    client: v.optional(CloudClientName),
    statuses,
  }),
  v.strictObject({
    kind: v.literal("github-app-installation"),
    apiOrigin: v.pipe(
      v.string(),
      v.url(),
      v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
    ),
    installationId: v.pipe(v.string(), v.minLength(1)),
    client: v.union([v.strictObject({ mind: v.literal("github") }), CloudClientName]),
    statuses,
  }),
  v.strictObject({ kind: v.literal("worker"), source: v.pipe(v.string(), v.minLength(1)), statuses }),
]);

export const StoredSecret = v.strictObject({
  cell: v.strictObject({
    context: v.pipe(v.string(), v.minLength(1)),
    urls: v.pipe(v.array(v.string()), v.minLength(1)),
    refresh: v.nullable(StoredRefresh),
    version: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
    nonce: v.pipe(v.string(), v.minLength(1)),
    material: v.strictObject({
      algorithm: v.literal("AES-256-GCM+SECRET-V1"),
      iv: v.pipe(v.string(), v.minLength(1)),
      ciphertext: v.pipe(v.string(), v.minLength(1)),
    }),
    byProxy: v.optional(v.literal(true)),
    placement: v.picklist(["header", "url"]),
    operations: v.array(v.picklist(SECRET_OPERATIONS)),
    lendTo: v.nullable(v.array(v.string())),
    statementPaths: v.optional(v.array(v.string())),
    bodyFields: v.optional(
      v.array(
        v.strictObject({
          method: v.string(),
          url: v.string(),
          field: v.string(),
          form: v.optional(v.literal(true)),
        }),
      ),
    ),
  }),
  public: v.optional(v.record(v.string(), v.string())),
});
export type StoredSecret = v.InferOutput<typeof StoredSecret>;
export type SealedCell = StoredSecret["cell"];

export type SecretFact =
  | {
      type: "events.iterate.com/secret/set";
      payload: {
        nonce?: string;
        path: string;
        urls: string[];
        refresh?: SecretRefreshKind;
        refreshSourceSha256?: string;
        public?: Record<string, string>;
        imported?: true;
        placement: "header" | "url";
        operations: SecretOperation[];
        lendTo: string[] | null;
        statementPaths?: string[];
        bodyFields?: SecretBodyField[];
        by?: { userId: string; email: string };
        proxy?: { mind: string; url: string };
      };
    }
  | { type: "events.iterate.com/secret/deleted"; payload: { path: string; nonce?: string; revoked?: boolean } }
  | {
      type: "events.iterate.com/secret/grant-refused";
      payload: { nonce: string; reason: string; revoked: boolean };
    }
  | {
      type: "events.iterate.com/secret/oauth-ended";
      payload: { nonce: string; status: "declined" | "failed"; error: string };
    }
  | { type: "events.iterate.com/secret/exported"; payload: { path: string } }
  | {
      type: "events.iterate.com/secret/refreshed";
      payload: { kind: SecretRefreshKind; ok: boolean; error?: string; answerLost?: boolean };
    }
  | {
      type: "events.iterate.com/secret/used";
      payload: {
        method: string;
        url: string;
        status: number;
        digest?: string;
        proxy?: string;
        inBody?: true;
      };
    }
  | {
      type: "events.iterate.com/secret/operated";
      payload: { verb: string; outcome: "answered" | "refused"; borrower?: string };
    }
  | {
      type: "events.iterate.com/secret/approval-requested";
      payload: { digest: string; method: string; url: string; bodyStart: string; from?: string };
    }
  | { type: "events.iterate.com/secret/request-approved"; payload: SignedDecision }
  | {
      type: "events.iterate.com/secret/request-rejected";
      payload: SignedDecision & { reason: string };
    }
  | { type: "events.iterate.com/secret/hold-expired"; payload: { digest: string } }
  | {
      type: "events.iterate.com/secret/approval-rule-configured";
      payload: {
        rule: ApprovalRule | null;
        by?: { userId: string; email: string };
        signer?: Signer;
        signed?: Envelope;
      };
    }
  | {
      type: "events.iterate.com/secret/statement-refused";
      payload: { statementType: string; reason: string; signer: Signer };
    };

export type Signer = { principal: Principal; key: string; label: string; userVerified?: boolean };

type SignedDecision = { digests: string[]; signer: Signer; signed: Envelope };
