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

test("a long context keeps its full path on synchronous input and root points", () => {
  const writeDataPoint = vi.fn();
  const fits = "/a" + "é".repeat(47);
  const first = fits + "x";
  const second = fits + "y";
  const measure = metrics({ writeDataPoint }, first);
  measureEvent(measure, sample);
  measure("rule_snapshot.root_ms", [20, 1, 0, 1, 20], "single");
  measureEvent(metrics({ writeDataPoint }, second), sample);
  measureEvent(metrics({ writeDataPoint }, fits), sample);
  const points = writeDataPoint.mock.calls.map(([point]) => point);
  expect(points.map((p) => p.blobs[1])).toEqual([first, first, second, fits]);
  const indexes = points.map((p) => p.indexes[0]);
  expect(indexes[0]).toEqual(indexes[1]);
  expect(indexes[0]).not.toEqual(indexes[2]);
  expect(indexes[3]).toEqual(fits);
  for (const index of indexes) expect(new TextEncoder().encode(index).length).toBeLessThanOrEqual(96);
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
