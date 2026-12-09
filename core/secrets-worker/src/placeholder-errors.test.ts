// A PLACEHOLDER THAT MISSES SAYS WHAT WOULD HIT: a field the secret lacks is answered with the
// names of its fields, never their values (a name that may be data only counted), and a getSecret(
// of another syntax is refused, not sent.
import { secretPathsReferenced } from "iterate/secret-placeholder";
import { expect, test } from "vitest";
import { substituteMindSecrets } from "./secrets.ts";

test("a missing field lists the fields the secret has, and a JSON-quoted key is refused", async () => {
  const grant = {
    accessToken: "token-value",
    refreshToken: "refresh-value",
    scope: { granted: "read" },
    "+447700900123": "data-keyed",
  };
  const request = (authorization: string) =>
    new Request("https://api.example.com/", { headers: { authorization } });

  await expect(
    substituteMindSecrets(
      request('Bearer getSecret("/secrets/grant", { field: "access_token" })'),
      () => grant,
    ),
  ).rejects.toThrow(
    /no string at field "access_token"; its fields are accessToken, refreshToken, scope\.granted, and 1 other$/,
  );
  expect(() =>
    secretPathsReferenced(request('Bearer getSecret("/secrets/grant", {"field":"accessToken"})')),
  ).toThrow(/a getSecret\( here is no placeholder/);
});
