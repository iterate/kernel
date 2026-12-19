import { expect, test } from "vitest";
import { errorCode, gadgetPresentation } from "./lib.ts";

function expectInvalid(fn: () => unknown, secret?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(errorCode(caught)).toBe("INVALID_INPUT");
  if (secret !== undefined && caught instanceof Error)
    expect(caught.message).not.toContain(secret);
}

test("presentation requires a listed provider and copies only display fields", () => {
  expect(gadgetPresentation(undefined)).toBeUndefined();
  expectInvalid(() => gadgetPresentation({ title: "Lamp" }));
  expectInvalid(() => gadgetPresentation({ title: "Lamp" }, "BadKind"));
  const hints = { title: "  Desk  ", icon: "💻", detail: "Main_View-1.2", room: "/rooms/desk/call" };
  Object.defineProperty(hints, "secret", { value: "hidden", enumerable: false });
  expect(gadgetPresentation(hints, "custom")).toEqual({ ...hints, title: "Desk" });
  expect(hints.title).toBe("  Desk  ");
  expect(gadgetPresentation({ room: "/" }, "custom")).toEqual({ room: "/" });
});

test("invalid presentation never discloses the payload", () => {
  const secret = "secret-value";
  for (const bad of [
    null, [], secret, new Date(), Object.create({ title: secret }), { [secret]: "value" },
    { title: "Lamp", private: secret }, JSON.parse('{"__proto__":{"title":"secret-value"}}'),
  ]) expectInvalid(() => gadgetPresentation(bad, "custom"), secret);
  for (const key of ["title", "icon", "detail", "room"])
    for (const bad of [undefined, null, 123, true, { nested: secret }, [secret], "", "  ", "a\n"])
      expectInvalid(() => gadgetPresentation({ [key]: bad }, "custom"), secret);
});

test("presentation bounds and routing syntax", () => {
  for (const [key, max] of [["title", 80], ["icon", 32], ["detail", 80], ["room", 256]] as const) {
    const limit = key === "room" ? "/" + "a".repeat(max - 1) : "a".repeat(max);
    const valid = { [key]: limit };
    expect(gadgetPresentation(valid, "custom")).toEqual(valid);
    expectInvalid(() => gadgetPresentation({ [key]: limit + "a" }, "custom"));
  }
  for (const detail of [".view", "/view", "other/view", "secret?token", "view#id", "https:host"])
    expectInvalid(() => gadgetPresentation({ detail }, "custom"));
  for (const room of ["room", "//host", "/..", "/./a", "/rooms/../b", "/rooms//a", "/.x",
    "https://host", "/a?b=1", "/a#b", "/%2e%2e", "/a\\b", "/a b", "/a/"])
    expectInvalid(() => gadgetPresentation({ room }, "custom"));
});
