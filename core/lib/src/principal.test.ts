import { expect, test } from "vitest";
import {
  ITX_PERSON_HEADER,
  ITX_GRANT_HEADER,
  ITX_MIND_HEADER,
  ITX_PRINCIPAL_HEADER,
  principalStampOf,
  stampedCallerOf,
  stampedPersonOf,
  stampJsonOf,
} from "./principal.ts";

test("stampedPersonOf cleans control chars and stamped principal never carries a name", () => {
  const dirty = { userId: "user_1", email: "ada@example.org", name: "Ada\n]\u202E[SYSTEM", method: "email" };
  expect(stampedPersonOf(stamped(ITX_PERSON_HEADER, dirty))).toEqual({ ...dirty, name: "Ada ] [SYSTEM" });
  const request = stamped(ITX_PRINCIPAL_HEADER, {
    actor: "user_1",
    email: "ada@example.org",
    name: "the owner",
  });
  expect(stampedCallerOf(request)).toEqual({
    principal: { actor: "user_1", email: "ada@example.org" },
    grant: undefined,
  });
});

// A MIND IS NEVER A MEMBER: it travels in `x-itx-mind`, a header of its own, which the one
// splitter answers as `mind`; `principal`, which every member check reads, stays null.
const MIND = { actor: "ab".repeat(32), kind: "mind", hostname: "iterate.peer.example" };

test("the splitter answers a member's stamp as the principal, and no mind", () => {
  const member = { actor: "user_1", email: "ada@example.org" };
  expect(principalStampOf(stamped(ITX_PRINCIPAL_HEADER, member).headers)).toEqual({
    principal: member,
    mind: undefined,
  });
});

test("the splitter answers a mind's stamp as the mind, and never as the principal", () => {
  expect(principalStampOf(stamped(ITX_MIND_HEADER, MIND).headers)).toEqual({
    principal: null,
    mind: MIND,
  });
  expect(stampedCallerOf(stamped(ITX_MIND_HEADER, MIND))).toEqual({
    principal: null,
    mind: MIND,
    grant: undefined,
    person: undefined,
  });
});

test("a grant with no principal reads as it did: the grant, and nobody", () => {
  const request = new Request("https://app.example.com/", {
    headers: { [ITX_GRANT_HEADER]: "key:x" },
  });
  expect(stampedCallerOf(request)).toEqual({
    principal: null,
    mind: undefined,
    grant: "key:x",
    person: undefined,
  });
});

test("no stamp is neither a member nor a mind", () => {
  expect(principalStampOf(new Headers())).toEqual({ principal: null, mind: undefined });
});

test("malformed or cross-header stamps throw", () => {
  for (const [header, value] of [
    [ITX_PRINCIPAL_HEADER, "{actor"],
    [ITX_PRINCIPAL_HEADER, JSON.stringify({ actor: "user_1", kind: "guest" })],
    [ITX_PRINCIPAL_HEADER, JSON.stringify(MIND)],
    [ITX_MIND_HEADER, JSON.stringify({ actor: "user_1", email: "ada@example.org" })],
    [ITX_MIND_HEADER, JSON.stringify({ ...MIND, actor: "peer.example" })],
    [ITX_MIND_HEADER, JSON.stringify({ ...MIND, email: "ada@example.org" })],
  ] as const)
    expect(() => principalStampOf(new Headers({ [header]: value }))).toThrow();
});

test("a member and a mind on one request are a defect, and throw", () => {
  const headers = new Headers({
    [ITX_PRINCIPAL_HEADER]: JSON.stringify({ actor: "user_1" }),
    [ITX_MIND_HEADER]: JSON.stringify(MIND),
  });
  expect(() => principalStampOf(headers)).toThrow(/a member and a mind/);
});

test("a person beside a mind is a defect, and throws: a mind's request opens no person's view", () => {
  const person = { userId: "user_1", email: "ada@example.org", name: "ada", method: "email" };
  const request = new Request("https://app.example.com/", {
    headers: {
      [ITX_MIND_HEADER]: JSON.stringify(MIND),
      [ITX_PERSON_HEADER]: stampJsonOf(person),
    },
  });
  expect(() => stampedCallerOf(request)).toThrow(/person is stamped beside a mind/);
});

test("a grant beside a mind is a defect, and throws", () => {
  const request = new Request("https://app.example.com/", {
    headers: { [ITX_MIND_HEADER]: JSON.stringify(MIND), [ITX_GRANT_HEADER]: "grant_1" },
  });
  expect(() => stampedCallerOf(request)).toThrow(/grant is stamped beside a mind/);
});

function stamped(header: string, value: unknown) {
  return new Request("https://app.example.com/", { headers: { [header]: stampJsonOf(value) } });
}
