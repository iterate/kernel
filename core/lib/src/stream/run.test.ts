import * as v from "valibot";
import { expect, test } from "vitest";
import { RunEventCatalog, RunRequested } from "./run.ts";

test("run requests preserve opaque origin fields and environment zero", () => {
  expect(v.parse(RunRequested, {
    code: "async (itx) => null",
    origin: { offset: 7, partIndex: 0, llmRequestOffset: 3 },
    environment: 0,
  })).toMatchObject({
    origin: { offset: 7, partIndex: 0, llmRequestOffset: 3 },
    environment: 0,
  });
});

test("legacy run requests remain valid and origin offsets are positive", () => {
  expect(v.parse(RunRequested, { code: "async (itx) => null" }).origin).toBeUndefined();
  expect(() => v.parse(RunRequested, {
    code: "async (itx) => null",
    origin: { offset: 0 },
  })).toThrow();
});

test("durable run event catalog documents offline JSON-persistable settlement", () => {
  expect(RunEventCatalog.events["events.iterate.com/itx/run-requested"].description).toMatch(
    /durable offline/i,
  );
  expect(RunEventCatalog.events["events.iterate.com/itx/run-settled"].description).toMatch(
    /JSON-persistable/,
  );
});
