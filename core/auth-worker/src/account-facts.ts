import { type Facts, withFacts } from "iterate/facts";
import type { Envelope } from "iterate/signed";

type SignedBy = {
  signer: {
    principal: { actor: string; email: string };
    key: string;
    label: string;
  };
  signed: Envelope;
};

type SignedIn =
  | { method: "passkey"; key: string; session: string; at: number }
  | { method: "cloudflare-access" | "member-link" | "recovery-link" | "dev-mind" | "email"; session: string; at: number }
  | { method: "mind"; mind: string; hostname: string; at: number };

type KeyAdded =
  | (Partial<SignedBy> & { key: string; label: string; format: "webauthn"; at: number })
  | {
      key: string;
      label: string;
      format: "p256";
      at: number;
      actor: string;
      paths: string[];
      provide?: string;
      cloud?: string;
      addedBy: string;
    };

export type AccountFact = (
  | { type: "events.iterate.com/account/signed-in"; payload: SignedIn }
  | {
      type: "events.iterate.com/account/consent-approved";
      payload: { clientId: string; clientName: string; minds: null; scopes: string[] };
    }
  | { type: "events.iterate.com/account/grant-ended"; payload: { grantId: string } }
  | { type: "events.iterate.com/account/session-ended"; payload: { session: string; at: number } }
  | { type: "events.iterate.com/account/member-added"; payload: SignedBy & { email: string } }
  | { type: "events.iterate.com/account/member-removed"; payload: { email: string } }
  | { type: "events.iterate.com/account/member-link-made"; payload: { email: string; expires: number } }
  | { type: "events.iterate.com/account/person-blocked"; payload: { email: string } }
  | { type: "events.iterate.com/account/person-unblocked"; payload: { email: string } }
  | {
      type: "events.iterate.com/account/let-in-approved";
      payload: {
        grantId: string;
        clientId: string;
        clientName: string;
        reason: string;
        until: number;
        signer?: { actor: string; key: string };
      };
    }
  | {
      type: "events.iterate.com/account/device-confirmed";
      // `devMind`: confirmed by a dev mind's session with no passkey to press (./dev-mind.ts)
      payload: (SignedBy | { devMind: true }) & {
        userCode: string;
        clientId: string;
        clientName: string;
        resource: string;
        letIn?: { seconds: number; reason: string };
      };
    }
  | { type: "events.iterate.com/account/key-added"; payload: KeyAdded }
  | {
      type: "events.iterate.com/account/key-removed";
      payload: { key: string; label: string; actor?: string; at: number; removedBy?: string };
    }
  | {
      type: "events.iterate.com/account/guest-signed-in";
      payload: { userId: string; name?: string; app: string; at: number };
    }
  | {
      type: "events.iterate.com/account/guest-refused";
      payload: { reason: "rate" | "session-rate" | "blocked"; app: string; at: number };
    }
  | {
      type: "events.iterate.com/account/sign-in-vouched";
      payload: { mind: string; hostname: string; at: number };
    }
) & { idempotencyKey?: string };

// A record for the mind, never the authority: members and live grants are this Worker's D1 and KV.
export class AccountFacts {
  readonly #facts: Facts = [];

  add(userId: string, fact: AccountFact) {
    this.#facts.push({ path: `/users/${userId}`, events: [fact] });
  }

  addToMind(fact: AccountFact) {
    this.#facts.push({ path: "/", events: [fact] });
  }

  on(response: Response): Response {
    return withFacts(response, this.#facts);
  }

  get list(): Facts {
    return [...this.#facts];
  }
}
