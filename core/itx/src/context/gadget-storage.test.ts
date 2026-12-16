import { expect, test } from "vitest";
import { bindGadgetStorage, DurableObjectNameCodec as codec } from "./paths.ts";

const mindId = "a".repeat(64);

test("a fresh namespace uses only canonical names, at every depth", () => {
  bindGadgetStorage({ mindId, gadgetStorage: { mindId, paths: [] } });
  for (const suffix of ["", "/phone", "/phone/log/sensors"]) {
    const path = "/gadgets/live" + suffix;
    expect(codec.stringify(path)).toBe(path);
    expect(codec.parse(path)).toEqual({ path, name: path });
    expect(() => codec.parse("/devices" + suffix)).toThrow();
    expect(() => codec.address("/devices" + suffix)).toThrow();
  }
});

test("a missing or foreign inventory cannot select storage for a hosted mind", () => {
  for (const gadgetStorage of [undefined, { mindId: "b".repeat(64), paths: [] }]) {
    bindGadgetStorage({ mindId, gadgetStorage });
    expect(() => codec.address("/gadgets/live/new")).toThrow(/inventory/);
    expect(() => codec.parse("/devices/old")).toThrow(/inventory/);
  }
});
