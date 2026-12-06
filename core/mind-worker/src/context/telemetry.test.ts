import { expect, test } from "vitest";
import { errorCode } from "iterate/lib";
import type { TelemetryService } from "iterate/workers";
import { PLATFORM_WAKE_EVENTS, telemetryRoots } from "./telemetry.ts";

test("every context is owed the row that sends its events to the platform, under one key", () => {
  expect(PLATFORM_WAKE_EVENTS).toEqual([
    {
      type: "events.iterate.com/itx/subscription-configured",
      idempotencyKey: "itx/platform-subscription",
      payload: {
        name: "platform",
        target: "itx.builtins.platformHook.deliverEvents",
        afterOffset: 0,
      },
    },
  ]);
});

test("a query that the telemetry Worker refused is thrown to its caller with the refusal's code and words", async () => {
  const asked: unknown[] = [];
  let answer: Awaited<ReturnType<TelemetryService["query"]>> = {
    rows: [{ n: 1 }],
    sql: "SELECT 1",
  };
  const { query } = telemetryRoots(
    () =>
      ({
        queryTelemetry: async (...input: unknown[]) => (asked.push(input), answer),
      }) as never,
  ).telemetry.build();
  expect(await query("SELECT 1", { hours: 2 })).toEqual({ rows: [{ n: 1 }], sql: "SELECT 1" });
  expect(asked).toEqual([["SELECT 1", 2]]);
  answer = { refused: { code: "INVALID_INPUT", message: "itx.telemetry.query: one SELECT only" } };
  const refused: unknown = await query("SHOW TABLES").catch((error: unknown) => error);
  expect(errorCode(refused)).toBe("INVALID_INPUT");
  expect(String(refused)).toBe("Error: itx.telemetry.query: one SELECT only");
});
