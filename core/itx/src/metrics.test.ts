import { expect, test, vi } from "vitest";
import { measureEvent, metrics } from "./metrics.ts";

const sample = {
  type: "events.iterate.com/metric/measured",
  ephemeral: true,
  source: { config: true as const },
  payload: { name: "example.wait_ms", label: "start", values: [0, 34] },
};

test("a config sample uses the host path, with a separate application namespace", () => {
  const writeDataPoint = vi.fn();
  measureEvent(metrics({ writeDataPoint }, "/example"), sample);
  expect(writeDataPoint).toHaveBeenCalledWith({
    indexes: ["/example"],
    blobs: ["app.example.wait_ms", "/example", "start"],
    doubles: [0, 34],
  });
});

test("durable, unsigned, unrelated or malformed events never write points", () => {
  const write = vi.fn();
  for (const event of [
    { ...sample, ephemeral: false },
    { ...sample, source: {} },
    { ...sample, type: "other" },
    ...[{ name: "bad name" }, { values: [] }, { values: [Infinity] },
      { values: Array(21).fill(1) }, { values: ["1"] }, { label: "a".repeat(129) }]
      .map((patch) => ({ ...sample, payload: { ...sample.payload, ...patch } })),
  ]) measureEvent(write, event);
  expect(write).toHaveBeenCalledTimes(0);
});
