import * as v from "valibot";
import { expect, test } from "vitest";
import { EmailContract } from "./email.ts";

test("email schemas reject incomplete payloads and accept arrived mail", () => {
  for (const { payloadSchema } of Object.values(EmailContract.events)) {
    expect(v.safeParse(payloadSchema, {}).success).toBe(false);
    expect(() => v.parse(payloadSchema, {})).toThrow();
  }
  const schema = EmailContract.events["events.iterate.com/email/arrived"].payloadSchema;
  const mail = { key: "inbox/1", from: "a@example.org", to: "b@example.org", size: 1, messageId: null };
  expect(v.parse(schema, mail)).toEqual(mail);
  expect(v.safeParse(schema, mail)).toMatchObject({ success: true, output: mail });
});
