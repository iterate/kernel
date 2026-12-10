// dev-mind.test.ts — WHAT A DEV MIND OFFERS A PERSON (./dev-mind.ts): on a mind at example.com
// whose one owner signs in through Cloudflare Access, with no passkey. While nobody there has a
// passkey, no page offers one: there is none to sign in with, and none to confirm a new one with.
import { expect, test } from "vitest";
import { devMindSessionCookie } from "./access-sign-in.ts";
import { isDevMind } from "./dev-mind.ts";
import { authResponse } from "./http.ts";
import { sqliteStack } from "./test-support/index.ts";
import { userOf } from "./users.ts";

const OWNER = "owner@example.net";
const ISSUER = "https://iterate.example.com";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

test("the sign-in page of a dev mind where nobody has a passkey offers Cloudflare's way alone", async () => {
  const mind = mindOf({ devMind: true });
  const page = await mind.page("/sign-in");
  expect(page).toContain("Sign in with Cloudflare");
  expect(page).not.toContain("Sign in with a passkey");
  expect(page).not.toContain("navigator.credentials");
});

test("the keys page of such a mind adds no passkey: the owner's session has none to confirm a new one with", async () => {
  const mind = mindOf({ devMind: true });
  const page = await mind.page("/keys", await mind.signedIn(OWNER));
  expect(page).toContain("Your keys for iterate.example.com");
  expect(page).toContain("nobody here has a passkey");
  expect(page).not.toContain("Add a passkey");
  expect(page).not.toContain("navigator.credentials.create");
});

test("once a passkey is in a dev mind, its pages offer passkeys again", async () => {
  const mind = mindOf({ devMind: true });
  const owner = await mind.signedIn(OWNER);
  await mind.passkeyOf(OWNER);
  expect(await mind.page("/sign-in")).toContain("Sign in with a passkey");
  expect(await mind.page("/keys", owner)).toContain("Add a passkey");
});

test("a mind that is no dev mind offers its passkey sign-in before anybody has a passkey, as it did", async () => {
  const mind = mindOf({});
  const page = await mind.page("/sign-in");
  expect(page).toContain("Set up your first passkey");
  expect(page).toContain("Sign in with a passkey");
  expect(page).not.toContain("Sign in with Cloudflare");
});

function mindOf(config: { devMind?: true }) {
  const { env } = sqliteStack(config);
  return {
    /** The text of a page of the control plane, as the person whose cookie it is, or as nobody. */
    async page(path: string, cookie = "") {
      const answer = await authResponse(
        new Request(`${ISSUER}${path}`, { headers: cookie ? { cookie } : {} }),
        env,
        ctx,
      );
      return await answer.text();
    },
    /** The cookie of `email`'s session after Cloudflare Access proved the address: what
     *  `/sign-in/access` does on a dev mind once it has checked Cloudflare's token. */
    async signedIn(email: string) {
      expect(await isDevMind(env)).toBe(true);
      const signedIn = await devMindSessionCookie(env, new Request(`${ISSUER}/sign-in/access`), email);
      if ("refused" in signedIn) throw new Error(signedIn.refused);
      return signedIn.cookies[0]!.split(";")[0]!;
    },
    /** A passkey of `email` in the mind, as the recovery command's link lets an owner add one. */
    async passkeyOf(email: string) {
      const person = await userOf(env.DB, email);
      await env.DB.prepare(
        `insert into keys (id, user_id, public_key, format, label, added_via, added_by, added_at)
         values (?2, ?1, ?2, 'webauthn', 'a passkey', 'first-passkey', ?1, 1)`,
      )
        .bind(person.id, `key-of-${person.id}`)
        .run();
    },
  };
}
