import { expect, test } from "vitest";
import { DurableObjectNameCodec as codec } from "./paths.ts";

test("live gadget storage uses its own name and cannot reopen a retired context", () => {
  for (const path of ["/", "/gadgets", "/gadgets/live/desk", "/gadgets/desk", "/devices-old"]) {
    expect(codec.stringify(path)).toBe(path);
    expect(codec.parse(path)).toEqual({ path, name: path });
  }
  for (const path of ["/devices", "/devices/desk", "/other/../devices/desk"]) {
    expect(() => codec.stringify(path)).toThrow();
    expect(() => codec.address(path)).toThrow();
    expect(() => codec.parse(path)).toThrow();
  }
});
