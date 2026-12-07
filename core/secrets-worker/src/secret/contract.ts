import { z } from "zod";
import {
  SECRET_OPERATIONS,
  type SecretBodyField,
  type SecretOperation,
  type SecretRefresh,
} from "iterate/api";
import type { Principal } from "iterate/principal";
import type { Envelope } from "iterate/signed";
import type { ApprovalRule } from "../approval.ts";

export const SecretRefreshKind = z.enum([
  "oauth-refresh-token",
  "github-app-installation",
  "worker",
] satisfies SecretRefresh["kind"][]);
export type SecretRefreshKind = z.infer<typeof SecretRefreshKind>;

const CloudClientName = z.strictObject({
  cloud: z.string().min(1),
  origin: z
    .url({ protocol: /^https$/ })
    .refine((url) => URL.parse(url)?.origin === url, "an origin, with no path"),
});
const statuses = z.array(z.number().int()).min(1).optional();
const StoredRefresh: z.ZodType<SecretRefresh> = z.union([
  z.strictObject({
    kind: z.literal("oauth-refresh-token"),
    tokenEndpoint: z.url({ protocol: /^https$/ }),
    clientAuth: z.enum(["client_secret_basic", "client_secret_post", "none"]),
    grantedWithin: z.array(z.string().min(1)).optional(),
    resource: z.string().min(1).optional(),
    client: z
      .union([CloudClientName, z.strictObject({ stack: z.literal("cloudflare") })])
      .optional(),
    statuses,
  }),
  z.strictObject({
    kind: z.literal("github-app-installation"),
    apiOrigin: z.url({ protocol: /^https$/ }),
    installationId: z.string().min(1),
    client: z.union([z.strictObject({ mind: z.literal("github") }), CloudClientName]),
    statuses,
  }),
  z.strictObject({ kind: z.literal("worker"), source: z.string().min(1), statuses }),
]);

export const StoredSecret = z.strictObject({
  cell: z.strictObject({
    context: z.string().min(1),
    urls: z.array(z.string()).min(1),
    refresh: StoredRefresh.nullable(),
    version: z.number().int().positive(),
    nonce: z.string().min(1),
    material: z.strictObject({
      algorithm: z.literal("AES-256-GCM+SECRET-V1"),
      iv: z.string().min(1),
      ciphertext: z.string().min(1),
    }),
    byProxy: z.literal(true).optional(),
    placement: z.enum(["header", "url"]),
    operations: z.array(z.enum(SECRET_OPERATIONS)),
    lendTo: z.array(z.string()).nullable(),
    statementPaths: z.array(z.string()).optional(),
    bodyFields: z
      .array(
        z.strictObject({
          method: z.string(),
          url: z.string(),
          field: z.string(),
          form: z.literal(true).optional(),
        }),
      )
      .optional(),
  }),
  public: z.record(z.string(), z.string()).optional(),
});
export type StoredSecret = z.infer<typeof StoredSecret>;
export type SealedCell = StoredSecret["cell"];

export type SecretFact =
  | {
      type: "events.iterate.com/secret/set";
      payload: {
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
  | { type: "events.iterate.com/secret/deleted"; payload: { path: string } }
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
