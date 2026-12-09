import { expect, test } from "vitest";
import { beginChain, currentCause, runCausedBy } from "./cause.ts";

test("beginChain runs its work under no cause, whatever cause runs around it", async () => {
  const around = { chain: "2026-12-09T14:45:55.537Z with loaded code ~iu3sp", depth: 16 };
  await runCausedBy(around, async () => {
    expect(currentCause()).toEqual(around);
    await beginChain(async () => {
      await Promise.resolve();
      expect(currentCause()).toBeUndefined();
    });
    expect(currentCause()).toEqual(around);
  });
});
