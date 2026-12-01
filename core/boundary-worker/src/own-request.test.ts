import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { GUEST_COOKIES, OWN_REQUEST_ADDRESS, ownRequestHeaders } from "./own-request.ts";

test("the mind's own request to its host carries no session, and one fixed address in place of any it named", () => {
  const kept = ownRequestHeaders(
    new Headers({
      accept: "application/json",
      authorization: "Bearer the-app's-own",
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-iterate-session=someone's",
      // the address the auth Worker counts its limits by: only the edge may say it
      "CF-Connecting-IP": "203.0.113.7",
      "cf-ipcountry": "GB",
      // the edge's word that Cloudflare Access proved an address (the auth Worker's
      // `/sign-in/access`): the mind's own request brings none
      "cf-access-jwt-assertion": "a token that the mind's code holds",
      "x-forwarded-for": "203.0.113.7",
      "x-real-ip": "203.0.113.7",
      "true-client-ip": "203.0.113.7",
      forwarded: "for=203.0.113.7",
      "x-custom": "stays",
    }),
  );
  expect(Object.fromEntries(kept)).toEqual({
    accept: "application/json",
    authorization: "Bearer the-app's-own",
    "content-type": "application/x-www-form-urlencoded",
    "x-custom": "stays",
    // the one address of the mind's own requests: the auth Worker counts them as one client
    "cf-connecting-ip": OWN_REQUEST_ADDRESS,
  });
});

test("every request of the mind's own carries the same address, also one that named none", () => {
  const addresses = [
    new Headers(),
    new Headers({ "cf-connecting-ip": "203.0.113.7" }),
    new Headers({
      "CF-Connecting-IP": "198.51.100.9",
      "x-forwarded-for": "198.51.100.9",
    }),
  ].map((headers) => ownRequestHeaders(headers).get("cf-connecting-ip"));
  expect(addresses).toEqual(["192.0.0.8", "192.0.0.8", "192.0.0.8"]);
});

// Gross, and needs a rethink (./own-request.ts): a guest proves nothing, so the mind's code may be one.
test("the mind's own request keeps a guest's two cookies, and no other cookie beside them", () => {
  const cookieOf = (cookie: string) => ownRequestHeaders(new Headers({ cookie })).get("cookie");
  expect(
    cookieOf(
      [
        "__Host-iterate-auth-session=a member's",
        "__Host-iterate-auth-guest-form=the-form",
        "__Host-iterate-auth-mind-session=a mind's",
        "__Secure-iterate-auth-mind-form=a form's",
        "__Host-iterate-session=a host's",
        " __Host-iterate-auth-guest-session=the-guest ",
        "theme=dark",
      ].join(";"),
    ),
  ).toBe("__Host-iterate-auth-guest-form=the-form; __Host-iterate-auth-guest-session=the-guest");
  // a name that only begins or ends as a guest's, a value that names one, and no name at all
  expect(
    cookieOf(
      "__Host-iterate-auth-guest-session-2=x; x__Host-iterate-auth-guest-form=x; a=__Host-iterate-auth-guest-form=x; __Host-iterate-auth-guest-form",
    ),
  ).toBeNull();
  expect(cookieOf("__Host-iterate-auth-session=a member's; theme=dark")).toBeNull();
});

test("the two names are the auth Worker's own names of a guest's cookies", () => {
  const cookies = readFileSync(`${import.meta.dirname}/../../auth-worker/src/cookies.ts`, "utf8");
  const named = (constant: string) =>
    cookies.match(new RegExp(`const ${constant} = "([^"]+)"`))?.[1];
  expect([named("GUEST_COOKIE"), named("GUEST_FORM_COOKIE")]).toEqual(GUEST_COOKIES);
});
