// proof.ts — Minimal OCAP credential & proof ontology for Iterate.
//
// 1. Raw credentials are wrapped in `Redacted<RawCredential>` at the boundary so accidental
//    logging/JSON serialization prints `REDACTED` and raw secrets never cross an RPC hop.
// 2. Verified credentials become plain, immutable `Proof` facts in `CallerView.proofs[]`.
//    Core never interprets policy from `Proof[]` — it hands `(caller, target)` to composable
//    dynamic-Worker attenuators (`narrowMind` / `Attenuator`).
import { Redacted } from "./app-config.ts";
import type { GoldenTicket } from "./api.ts";
import type { Person } from "./principal.ts";
import type { Envelope } from "./signed.ts";

export type RawCredential =
  | { scheme: "bearer"; token: string }
  | { scheme: "cookie"; cookie: string }
  | { scheme: "visitor"; token: string }
  | { scheme: "envelope"; envelope: Envelope };

/** Boundary-only credential wrapper. Prints `REDACTED` and cannot be cloned across Workers RPC. */
export type Credential = Redacted<RawCredential>;

export const redactCredential = (raw: RawCredential): Credential => new Redacted(raw);

type Checked = {
  /** Origin or resource the credential was verified against (e.g. `https://petshop.iterate.com`). */
  audience: string;
  /** Unix epoch ms when this proof expires (optional for non-expiring proofs). */
  endsAt?: number;
};

/** One verified fact produced by the boundary. Plain data; grants no authority by itself. */
export type Proof = Checked &
  (
    | { kind: "browser"; id: string }
    | {
        kind: "user";
        id: string;
        method: "passkey" | "email" | "guest";
        email?: string;
        name?: string;
        member?: true;
        grant?: string;
      }
    | { kind: "ticket"; id: string; path: string; createdBy?: string; label?: string }
    | { kind: "mind"; id: string; hostname: string; userId?: string }
    | { kind: "signature"; issuer: string; over: string; for?: string }
  );

/** Read-only caller facts handed to `narrowMind` / `Attenuator.attenuate`. */
export type CallerView = {
  readonly proofs: readonly Proof[];
  readonly via: string | null;
  readonly browserId?: string;
};

/** Composable dynamic-Worker attenuator interface (same shape for `itx` and outbound `fetch`). */
export interface Attenuator<In = unknown, Out = unknown> {
  attenuate(target: In, caller: CallerView): Out | null | Promise<Out | null>;
}

/** Convert a boundary-verified `PersonApiCaller` into its canonical `Proof[]` list. */
export function proofsFromCaller(input: {
  person: Person | null;
  member: boolean;
  via: string | null;
  browserId?: string;
  ticket?: GoldenTicket;
  endsAt?: number;
}): Proof[] {
  const proofs: Proof[] = [];
  const audience = input.via ? `https://${input.via}` : "*";
  const timing = input.endsAt !== undefined ? { endsAt: input.endsAt } : {};

  if (input.browserId) {
    proofs.push({ kind: "browser", id: input.browserId, audience, ...timing });
  } else if (input.person?.method === "anonymous") {
    const id = input.person.userId.replace(/^anon:/, "");
    if (id) proofs.push({ kind: "browser", id, audience, ...timing });
  }

  if (input.person) {
    if (input.person.method === "mind") {
      proofs.push({
        kind: "mind",
        id: input.person.mind.id,
        hostname: input.person.mind.hostname,
        userId: input.person.mind.userId,
        audience,
        ...timing,
      });
    } else if (input.person.method !== "anonymous") {
      proofs.push({
        kind: "user",
        id: input.person.userId,
        method: input.person.method,
        ...(input.person.email && { email: input.person.email }),
        ...(input.person.name && { name: input.person.name }),
        ...(input.member && { member: true as const }),
        audience,
        ...timing,
      });
    }
  }

  if (input.ticket) {
    proofs.push({
      kind: "ticket",
      id: input.ticket.id,
      path: input.ticket.path,
      ...(input.ticket.createdBy !== undefined && { createdBy: input.ticket.createdBy }),
      ...(input.ticket.label !== undefined && { label: input.ticket.label }),
      audience,
      ...timing,
    });
  }

  return proofs;
}
