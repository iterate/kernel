import { expect, test } from "vitest";
import {
  MELD_SCOPE,
  meldOAuthOptions,
  mindClientIdOf,
  mindClientOf,
  simpleIdentityOf,
  simpleMindIdOf,
} from "./simple-identity.ts";

test("meldOAuthOptions builds generic OAuth options targeting the peer origin", () => {
  const from = { controlPlaneHostname: "iterate.alice.example", identity: "simple" as const };
  const built = meldOAuthOptions({
    to: "iterate.bob.example",
    from,
    urls: ["https://proxy.bob.example"],
    next: "https://iterate.alice.example/done",
  });
  expect(built).toEqual({
    path: "/secrets/meld.iterate.bob.example",
    options: {
      authorizationEndpoint: "https://iterate.bob.example/oauth2/auth",
      tokenEndpoint: "https://iterate.bob.example/oauth2/token",
      clientId: mindClientIdOf(from),
      clientAuth: "none",
      scope: MELD_SCOPE,
      extra: { resource: "https://iterate.bob.example/api" },
      urls: ["https://iterate.bob.example", "https://proxy.bob.example"],
      straightToProvider: true,
      next: "https://iterate.alice.example/done",
    },
  });
});

test("simpleIdentityOf and mindClientOf advertise the mind's OAuth client metadata", async () => {
  const hostname = "iterate.alice.example";
  const mindId = await simpleMindIdOf(hostname);
  const identity = await simpleIdentityOf({
    mindId,
    controlPlaneHostname: hostname,
    ownerEmails: ["alice@elsewhere.example"],
  });
  expect(identity.mind).toBe(mindId);
  expect(identity.client_id).toBe(`https://${hostname}/.well-known/iterate`);
  expect(mindClientOf({ controlPlaneHostname: hostname }).client_id).toBe(
    `https://${hostname}/.well-known/iterate-client`,
  );
});
