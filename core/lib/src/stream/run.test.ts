import { expect, test } from "vitest";
import { RunRequested } from "./run.ts";

test("run requests preserve opaque origin fields and environment zero", () => {
  expect(RunRequested.parse({
    code: "async (itx) => null",
    origin: { offset: 7, partIndex: 0, llmRequestOffset: 3 },
    environment: 0,
  })).toMatchObject({
    origin: { offset: 7, partIndex: 0, llmRequestOffset: 3 },
    environment: 0,
  });
});

test("legacy run requests remain valid and origin offsets are positive", () => {
  expect(RunRequested.parse({ code: "async (itx) => null" }).origin).toBeUndefined();
  expect(() => RunRequested.parse({
    code: "async (itx) => null",
    origin: { offset: 0 },
  })).toThrow();
});
