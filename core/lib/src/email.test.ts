import { expect, test } from "vitest";
import { EmailContract } from "./email.ts";

test("email payloads retain parse and safeParse for existing apps", () => {
  for (const { payloadSchema } of Object.values(EmailContract.events)) {
    expect(payloadSchema.safeParse({}).success).toBe(false);
    expect(payloadSchema.safeParse({}).data).toBeUndefined();
    expect(() => payloadSchema.parse({})).toThrow();
  }
  const schema = EmailContract.events["events.iterate.com/email/arrived"].payloadSchema;
  const mail = { key: "inbox/1", from: "a@example.org", to: "b@example.org", size: 1, messageId: null };
  expect(schema.parse(mail)).toEqual(mail);
  expect(schema.safeParse(mail)).toEqual({ success: true, data: mail });
});
