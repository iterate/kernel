import * as v from "valibot";
import { expect, test } from "vitest";
import {
  ApprovalRule,
  isTightening,
  methodsOf,
  requestOfText,
  requestText,
  ruleMatches,
} from "./approval.ts";

const gmailPost = v.parse(ApprovalRule, {
  methods: ["post"],
  hosts: ["Gmail.googleapis.com"],
});

test("method and host matching holds matching POST, ignores GET, other hosts, and subdomains", () => {
  expect([
    ruleMatches(gmailPost, "POST", "https://gmail.googleapis.com/x", null),
    ruleMatches(gmailPost, "post", "https://gmail.googleapis.com/", null),
    ruleMatches(gmailPost, "GET", "https://gmail.googleapis.com/x", null),
    ruleMatches(gmailPost, "POST", "https://www.googleapis.com/x", null),
    ruleMatches(gmailPost, "POST", "https://x.gmail.googleapis.com/", null),
  ]).toEqual([true, true, false, false, false]);
});

test.for([
  { name: "read goes", body: jmap("Email/query", "Email/get"), held: false },
  { name: "send waits", body: jmap("Email/set", "EmailSubmission/set"), held: true },
  {
    name: "unicode escape waits",
    body: jmap("EmailSubmission/set").replace("EmailSubmission", "\\u0045mailSubmission"),
    held: true,
  },
  { name: "zero-width mark waits", body: jmap("Email\u200bSubmission/set"), held: true },
  {
    name: "duplicate JSON key waits",
    body: `{"methodCalls":[["EmailSubmission/set",{},"c0"]],"methodCalls":[["Email/get",{},"c0"]]}`,
    held: true,
  },
  { name: "non-JSON waits", body: `${jmap("Email/get").slice(0, -1)},}`, held: true },
  { name: "BOM waits", body: `\ufeff${jmap("Email/get")}`, held: true },
  { name: "unreadable body waits", body: null, held: true },
])("jsonStrings: $name", ({ body, held }) => {
  expect(ruleMatches(fastmailSend, "POST", "https://api.fastmail.com/jmap/api/", body)).toEqual(held);
});

test("freePaths frees exact paths or subtrees and holds traversal, escapes, queries, and sibling prefixes", () => {
  const rule = v.parse(ApprovalRule, {
    methods: ["POST"],
    hosts: ["a.com"],
    freePaths: ["/upload/", "/drafts"],
  });
  const held = (path: string) => ruleMatches(rule, "POST", `https://a.com${path}`, null);
  expect([
    held("/upload/u1"),
    held("/drafts"),
    held("/drafts/send"),
    held("/drafts/"),
    held("/draftsend"),
    held("/upload"),
    held("/upload/../api/"),
    held("/upload/x%2F..%2Fapi/"),
    held("/upload\\..\\api/"),
    held("/drafts?uploadType=media"),
  ]).toEqual([false, false, true, true, true, true, true, true, true, true]);
  for (const bad of ["/", "", "jmap/upload", "/jmap/../upload/", "/jmap/up%6Coad/", "/jmap/upload?x=1"])
    expect(v.safeParse(ApprovalRule, { methods: ["POST"], hosts: ["a.com"], freePaths: [bad] }).success).toBe(
      false,
    );
});

test("a request counts as every method it names: a POST that a header makes a DELETE is held by a rule for DELETE", () => {
  const deletes = v.parse(ApprovalRule, {
    methods: ["DELETE"],
    hosts: ["gmail.googleapis.com"],
  });
  const post = (headers: Record<string, string>) =>
    methodsOf(
      new Request("https://gmail.googleapis.com/x", {
        method: "POST",
        headers,
      }),
    );
  expect([
    post({}),
    post({ "X-HTTP-Method-Override": "delete" }),
    post({ "x-http-method": "PATCH", "X-Method-Override": " Delete " }),
  ]).toEqual([["POST"], ["POST", "DELETE"], ["POST", "PATCH", "DELETE"]]);
  const url = "https://gmail.googleapis.com/x";
  expect([
    ruleMatches(deletes, post({}), url, null),
    ruleMatches(deletes, post({ "X-HTTP-Method-Override": "delete" }), url, null),
    ruleMatches(deletes, post({ "X-Method-Override": "DELETE" }), url, null),
  ]).toEqual([false, true, true]);
});

test("a letter written as an escape once more, inside a string that its host reads again, is that letter", () => {
  const rule = v.parse(ApprovalRule, {
    methods: ["POST"],
    hosts: ["api.github.com"],
    jsonStrings: ["deleteRepo"],
  });
  // GraphQL in JSON: JSON reads \\u0064 as the six characters \u0064, and GraphQL reads those as d
  const body = (query: string) => JSON.stringify({ query });
  const url = "https://api.github.com/graphql";
  expect([
    ruleMatches(rule, "POST", url, body("mutation { deleteRepo }")),
    ruleMatches(rule, "POST", url, body("mutation { \\u0064eleteRepo }")),
    ruleMatches(rule, "POST", url, body("mutation { \\u{64}eleteRepo }")),
    // an escape may have any count of leading zeros
    ruleMatches(rule, "POST", url, body("mutation { \\u{0000064}eleteRepo }")),
    ruleMatches(rule, "POST", url, body("query { viewer { login } }")),
    // an escape for no character at all is left as it is written, and nothing throws
    ruleMatches(rule, "POST", url, body("query { \\u{FFFFFF} }")),
  ]).toEqual([true, true, true, true, false, false]);
});

test("isTightening allows tightening and refuses any loosening across methods, hosts, jsonStrings, and freePaths", () => {
  expect([
    isTightening(null, rule(["POST"], ["a.com"])),
    isTightening(rule(["POST"], ["a.com"]), rule(["POST", "PUT"], ["a.com", "b.com"])),
    isTightening(rule(["POST"], ["a.com"], ["Submission/set"]), rule(["POST"], ["a.com"], ["submission"])),
    isTightening(rule(["POST"], ["a.com"], undefined, ["/upload/"]), rule(["POST"], ["a.com"], undefined, ["/upload/files/"])),
    isTightening(rule(["POST", "PUT"], ["a.com"]), rule(["POST"], ["a.com"])),
    isTightening(rule(["POST"], ["a.com"]), null),
    isTightening(rule(["POST"], ["a.com"]), rule(["POST"], ["a.com"], ["Send"])),
    isTightening(rule(["POST"], ["a.com"], ["Submission"]), rule(["POST"], ["a.com"], ["Submission/set"])),
    isTightening(rule(["POST"], ["a.com"]), rule(["POST"], ["a.com"], undefined, ["/upload/"])),
    isTightening(rule(["POST"], ["a.com"], undefined, ["/drafts"]), rule(["POST"], ["a.com"], undefined, ["/drafts/"])),
    isTightening(rule(["POST"], ["a.com"], undefined, ["/upload/files/"]), rule(["POST"], ["a.com"], undefined, ["/upload/"])),
  ]).toEqual([true, true, true, true, false, false, false, false, false, false, false]);
});

test("a request's text sorts its headers, the hop headers left out, and the placeholder kept", () => {
  // exact: this text is what an approver hashes
  expect(
    text({
      "content-type": "application/json",
      authorization: 'Bearer getSecret("/secrets/gmail")',
      traceparent: "00-aaaa-bbbb-01",
      "cf-connecting-ip": "192.0.2.1",
      "x-iterate-cause": "/agents/one",
      "x-itx-secret-use": "/secrets/gmail",
      "content-length": "11",
    }),
  ).toEqual(
    '{"method":"POST","url":"https://gmail.googleapis.com/send","headers":[["authorization","Bearer getSecret(\\"/secrets/gmail\\")"],["content-type","application/json"]],"body":"{\\"raw\\":\\"x\\"}"}',
  );
});

test("two tries that differ only in hop headers are one text", () => {
  expect(text({ traceparent: "00-aaaa-01", "x-iterate-cause": "/a" })).toEqual(
    text({ traceparent: "00-cccc-01", "x-iterate-cause": "/b" }),
  );
});

test("the request a text holds is the request it was made of", async () => {
  const request = requestOfText(text({ "content-type": "application/json" }));
  expect({
    method: request.method,
    url: request.url,
    headers: [...request.headers],
    body: await request.text(),
  }).toEqual({
    method: "POST",
    url: "https://gmail.googleapis.com/send",
    headers: [["content-type", "application/json"]],
    body: '{"raw":"x"}',
  });
});

// JMAP reads and sends through one address, with a POST each: the method's name is in the body.
const fastmailSend = v.parse(ApprovalRule, {
  methods: ["POST"],
  hosts: ["api.fastmail.com"],
  jsonStrings: ["EmailSubmission/set"],
});
function jmap(...calls: string[]) {
  return JSON.stringify({
    methodCalls: calls.map((name, index) => [name, {}, `c${index}`]),
  });
}

function rule(methods: string[], hosts: string[], jsonStrings?: string[], freePaths?: string[]) {
  return v.parse(ApprovalRule, { methods, hosts, jsonStrings, freePaths });
}

function text(headers: Record<string, string>) {
  return requestText({
    method: "post",
    url: "https://gmail.googleapis.com/send",
    headers: new Headers(headers),
    body: '{"raw":"x"}',
  });
}
