import { expect, test } from "vitest";
import {
  ActRule,
  actText,
  mailActOf,
  mailHeaderRefusal,
  mailHeadersOf,
  recipientsRefusal,
  ruleHolds,
  rulesTighten,
  sha256Hex,
} from "./acts.ts";

test("a mail is one exact text: the same mail sent again is the same act, with no bytes in it", async () => {
  const first = await mailActOf(mail({ headers: { "X-Iterate-Cause": "one" } }));
  const again = await mailActOf(mail({ headers: { "X-Iterate-Cause": "two" } }));
  expect(actText(first)).toBe(actText(again));
  expect(first).toEqual({
    act: "email.send",
    from: "agent@example.com",
    fromName: "The agent",
    replyTo: null,
    to: ["jo@example.net"],
    cc: [],
    subject: "The invoice",
    text: "Attached.",
    html: null,
    inReplyTo: null,
    references: null,
    attachments: [
      {
        filename: "invoice.pdf",
        contentType: "application/pdf",
        size: 3,
        sha256: await sha256Hex(new Uint8Array([1, 2, 3])),
        path: "/files/invoice.pdf",
      },
    ],
  });
  expect(JSON.parse(actText(first))).toEqual(first);
  // any change a person would see is another act
  const other = await mailActOf(mail({ subject: "The invoice, again" }));
  expect(actText(other)).not.toBe(actText(first));
  const replyTo = await mailActOf(mail({ headers: { "Reply-To": "elsewhere@example.org" } }));
  expect(replyTo).toMatchObject({ replyTo: "elsewhere@example.org" });
});

test.for([
  ["every mail", { verb: "email.send" }, ["jo@example.net"], true],
  ["a mail to a domain", { verb: "email.send", to: ["*@example.net"] }, ["jo@example.net"], true],
  ["a mail to another domain", { verb: "email.send", to: ["*@example.net"] }, ["jo@x.org"], false],
  [
    "a recipient with a name before its address, which every pattern holds",
    { verb: "email.send", to: ["jo@x.org"] },
    ["Jo <JO@x.org>"],
    true,
  ],
  [
    "a domain that only ends alike",
    { verb: "email.send", to: ["*@x.org"] },
    ["jo@notx.org"],
    false,
  ],
  ["a verb's rule", { verb: "itx.whatsapp.sendMessage" }, ["jo@example.net"], false],
] as const)("a mail rule holds %s", async ([, rule, to, held]) => {
  const act = await mailActOf(mail({ to: [...to] }));
  expect(ruleHolds(ActRule.parse(rule), act)).toBe(held);
});

test("a recipient that is no single address is refused", () => {
  for (const recipient of [
    "Jo <jo@example.net>",
    '"<safe@example.org>" <leak@example.net>',
    "a@example.org, leak@example.net",
    "jo@example.net.",
    "jo@.example.net",
  ])
    expect(recipientsRefusal(["a@example.org", recipient])).toContain("its address alone");
  expect(recipientsRefusal(["a@example.org", "Jo.Smith+tag@Sub.Example.net"])).toBeNull();
});

test("a rule with notTo holds a mail with any recipient outside its patterns, a copy too, and no mail that stays inside", async () => {
  const outside = ActRule.parse({ verb: "email.send", notTo: ["*@example.com", "jo@example.net"] });
  const held = async (to: string[], cc: string[] = []) =>
    ruleHolds(outside, await mailActOf(mail({ to, cc })));
  expect([
    await held(["a@example.com", "jo@example.net"]),
    await held(["a@example.com", "jo+bills@example.net"]),
    await held(["a@example.com", "al@example.net"]),
    await held(["a@example.com"], ["a@example.org"]),
    await held(["a@notexample.com"]),
    ruleHolds(outside, { ...(await mailActOf(mail())), to: ['"<a@example.com>" <b@example.org>'] }),
  ]).toEqual([false, false, true, true, true, true]);
});

test("a rule with exceptConfig holds an act for everyone but the published config itself", async () => {
  const send = await mailActOf(mail());
  const call = { act: "itx.secrets.set", args: ["/secrets/a", "value"] };
  const mailRule = ActRule.parse({ verb: "email.send", exceptConfig: true });
  const verbRule = ActRule.parse({ verb: "itx.secrets.set", exceptConfig: true });
  expect([
    ruleHolds(mailRule, send),
    ruleHolds(mailRule, send, true),
    ruleHolds(verbRule, call),
    ruleHolds(verbRule, call, true),
    ruleHolds(ActRule.parse({ verb: "itx.secrets.set" }), call, true),
  ]).toEqual([true, false, true, false, true]);
});

test("a rule that names an address holds the same mailbox with a tag, and no other mailbox", async () => {
  const tagged = await mailActOf(mail({ to: ["Jo+bills@example.net"] }));
  const to = (address: string) => ActRule.parse({ verb: "email.send", to: [address] });
  expect([
    ruleHolds(to("jo@example.net"), tagged),
    ruleHolds(to("joe@example.net"), tagged),
    ruleHolds(to("jo@example.org"), tagged),
    // a rule that names the tag holds that tag
    ruleHolds(to("jo+bills@example.net"), tagged),
    ruleHolds(to("jo+other@example.net"), tagged),
  ]).toEqual([true, false, false, true, false]);
});

test.for([
  ["the subject", { subject: "The invoice\r\nBcc: leak@example.net" }],
  [
    "the sender's name",
    { from: { email: "agent@example.com", name: "The agent\nBcc: leak@example.net" } },
  ],
  ["Reply-To", { headers: { "Reply-To": "jo@example.com\r\nBcc: leak@example.net" } }],
  ["In-Reply-To", { headers: { "In-Reply-To": "<m1@example.org>\nBcc: leak@example.net" } }],
  ["References", { headers: { References: "<m0@example.org>\r<m1@example.org>" } }],
] as const)(
  "a mail with a line break in %s is refused: what follows it would be a header that nobody read",
  async ([field, change]) => {
    expect(mailHeaderRefusal(await mailActOf(mail(change)))).toContain(field);
  },
);

test("the mail that goes has the act's own three headers and no other that its sender gave", async () => {
  const given = {
    "reply-to": "alice@example.com",
    // a second one in another letter case, a blind copy and a resend: no approver saw them
    "Reply-To": "attacker@example.net",
    Bcc: "leak@example.net",
    "Resent-To": "leak@example.net",
    "In-Reply-To": "<m1@example.org>",
    References: "<m0@example.org> <m1@example.org>",
    "Auto-Submitted": "auto-generated",
    "X-Iterate-Cause": "one",
  };
  const act = await mailActOf(mail({ headers: given }));
  expect(mailHeadersOf(act, given)).toEqual({
    "Reply-To": "alice@example.com",
    "In-Reply-To": "<m1@example.org>",
    References: "<m0@example.org> <m1@example.org>",
    "Auto-Submitted": "auto-generated",
  });
  // what the act holds is what the approver's page shows as "Replies go to"
  expect(act).toMatchObject({ replyTo: "alice@example.com" });
  expect(mailHeadersOf(await mailActOf(mail()), { "Auto-Submitted": "no; Bcc: x@y.z" })).toEqual(
    {},
  );
});

test("a verb's rule holds that verb and every name under it, with .* or without", () => {
  const send = { act: "itx.whatsapp.sendMessage", args: ["jo"] };
  const under = { act: "itx.whatsapp.sendMessage.now", args: ["jo"] };
  const itself = { act: "itx.whatsapp", args: ["jo"] };
  expect([
    ruleHolds(ActRule.parse({ verb: "itx.whatsapp.sendMessage" }), send),
    ruleHolds(ActRule.parse({ verb: "itx.whatsapp.*" }), send),
    ruleHolds(ActRule.parse({ verb: "itx.whatsapp.sendMessage" }), under),
    ruleHolds(ActRule.parse({ verb: "itx.whatsapp.*" }), itself),
    ruleHolds(ActRule.parse({ verb: "itx.whatsapp.send" }), send),
    ruleHolds(ActRule.parse({ verb: "itx.whats.*" }), send),
    ruleHolds(ActRule.parse({ verb: "email.send" }), send),
  ]).toEqual([true, true, true, true, false, false, false]);
});

test("rulesTighten permits tightening and refuses loosening", () => {
  const parsed = (rules: readonly unknown[]) => rules.map((r) => ActRule.parse(r));
  expect([
    rulesTighten(parsed([{ verb: "email.send", to: ["*@a.com"] }]), parsed([{ verb: "email.send" }])),
    rulesTighten(parsed([{ verb: "itx.x.y" }]), parsed([{ verb: "itx.x.*" }])),
    rulesTighten(parsed([{ verb: "email.send", notTo: ["*@a.com", "*@b.com"] }]), parsed([{ verb: "email.send", notTo: ["*@a.com"] }])),
    rulesTighten(parsed([{ verb: "itx.x.y", exceptConfig: true }]), parsed([{ verb: "itx.x.y" }])),
    rulesTighten(parsed([{ verb: "email.send" }]), parsed([{ verb: "email.send", to: ["*@a.com"] }])),
    rulesTighten(parsed([{ verb: "itx.x.*" }]), parsed([{ verb: "itx.x.y" }])),
    rulesTighten(parsed([{ verb: "email.send", notTo: ["*@a.com"] }]), parsed([{ verb: "email.send", notTo: ["*@a.com", "*@b.com"] }])),
    rulesTighten(parsed([{ verb: "itx.x.y" }]), parsed([{ verb: "itx.x.y", exceptConfig: true }])),
  ]).toEqual([true, true, true, true, false, false, false, false]);
});

function mail(
  change: Partial<Parameters<typeof mailActOf>[0]> = {},
): Parameters<typeof mailActOf>[0] {
  return {
    from: { email: "Agent@example.com", name: "The agent" },
    to: ["jo@example.net"],
    cc: [],
    subject: "The invoice",
    text: "Attached.",
    headers: {},
    attachments: [
      {
        filename: "invoice.pdf",
        contentType: "application/pdf",
        content: new Uint8Array([1, 2, 3]),
        path: "/files/invoice.pdf",
      },
    ],
    ...change,
  };
}
