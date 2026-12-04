import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import {
  GUEST_COOKIES,
  HOST_SIGN_IN_COOKIES,
  MAILED_CODE_COOKIES,
  OWN_REQUEST_ADDRESS,
  ownRequestHeaders,
} from "./own-request.ts";

test("the mind's own request to its host carries no session on the issuer, and one fixed address in place of any it named", () => {
  const kept = ownRequestHeaders(
    new Headers({
      accept: "application/json",
      authorization: "Bearer the-app's-own",
      "content-type": "application/x-www-form-urlencoded",
      cookie: "__Host-iterate-auth-session=someone's",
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

// Gross, and needs a rethink (./own-request.ts): a guest proves nothing, so the mind's code may be
// one; and Jonas let the two cookies of a sign-in into an app's host through beside them, and
// then a mailed code's two.
test("the mind's own request keeps a guest's two cookies, the two of a sign-in into an app's host and a mailed code's two, and no other cookie beside them", () => {
  const cookieOf = (cookie: string) => ownRequestHeaders(new Headers({ cookie })).get("cookie");
  expect(
    cookieOf(
      [
        "__Host-iterate-auth-session=a member's",
        "__Host-iterate-auth-code=the-code",
        "__Host-iterate-auth-guest-form=the-form",
        "__Host-iterate-auth-mind-session=a mind's",
        "__Secure-iterate-auth-mind-form=a form's",
        "__Host-iterate-session=a host's",
        " __Host-iterate-auth-guest-session=the-guest ",
        "__Host-iterate-signed-out=1",
        "__Host-iterate-sign-in=%7B%22state%22%3A%22s%22%7D",
        "__Host-iterate-auth-email-session=a person's",
        "theme=dark",
      ].join(";"),
    ),
  ).toBe(
    "__Host-iterate-auth-code=the-code; __Host-iterate-auth-guest-form=the-form; __Host-iterate-session=a host's; __Host-iterate-auth-guest-session=the-guest; __Host-iterate-sign-in=%7B%22state%22%3A%22s%22%7D; __Host-iterate-auth-email-session=a person's",
  );
  // a name that only begins or ends as a kept one, a value that names one, and no name at all
  expect(
    cookieOf(
      "__Host-iterate-auth-guest-session-2=x; x__Host-iterate-auth-guest-form=x; a=__Host-iterate-auth-guest-form=x; __Host-iterate-auth-guest-form",
    ),
  ).toBeNull();
  expect(
    cookieOf(
      "__Host-iterate-session-2=x; x__Host-iterate-sign-in=x; a=__Host-iterate-session=x; __Host-iterate-sign-in; __Secure-iterate-session=x",
    ),
  ).toBeNull();
  expect(
    cookieOf(
      "__Host-iterate-auth-code-2=x; x__Host-iterate-auth-email-session=x; a=__Host-iterate-auth-code=x; __Host-iterate-auth-email-session",
    ),
  ).toBeNull();
  expect(cookieOf("__Host-iterate-auth-session=a member's; theme=dark")).toBeNull();
});

test("the host's two names are the boundary's own: the flow's cookie and the host session", () => {
  expect(HOST_SIGN_IN_COOKIES).toEqual(["__Host-iterate-sign-in", "__Host-iterate-session"]);
});

test("the two names are the auth Worker's own names of a guest's cookies", () => {
  const cookies = readFileSync(`${import.meta.dirname}/../../auth-worker/src/cookies.ts`, "utf8");
  const named = (constant: string) =>
    cookies.match(new RegExp(`const ${constant} = "([^"]+)"`))?.[1];
  expect([named("GUEST_COOKIE"), named("GUEST_FORM_COOKIE")]).toEqual(GUEST_COOKIES);
});

test("the mailed code's two names are the auth Worker's own: the code's cookie and its session's", () => {
  const source = (file: string) =>
    readFileSync(`${import.meta.dirname}/../../auth-worker/src/${file}`, "utf8");
  const named = (file: string, constant: string) =>
    source(file).match(new RegExp(`const ${constant} = "([^"]+)"`))?.[1];
  expect([
    named("email-sign-in.ts", "COOKIE"),
    named("cookies.ts", "EMAIL_SESSION_COOKIE"),
  ]).toEqual(MAILED_CODE_COOKIES);
  // the name that can be a member's is another, and is not kept
  expect(MAILED_CODE_COOKIES).not.toContain(named("cookies.ts", "SESSION_COOKIE"));
});
