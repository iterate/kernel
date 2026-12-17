import { expect, test, vi } from "vitest";
import { measureContextReady, measureEvent, metrics } from "./metrics.ts";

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

test("context startup links the next incarnation to the prior head without a wake callback", () => {
  const write = vi.fn();
  const fast = {
    entered: 3001, setup: 3003, restoring: 3010, restoreMs: 27, ready: 3041,
    incarnation: 243, through: 4607, reset: 0, queued: 0, isolateSince: 1250,
  };
  measureContextReady(write, "version", fast);
  expect(write).not.toHaveBeenCalled();
  measureContextReady(write, "version", { ...fast, reset: 3 });
  measureContextReady(write, "version", { ...fast, queued: 1 });
  measureContextReady(write, "version", { ...fast, ready: 3101 });
  expect(write.mock.calls).toEqual([
    ["context.ready_ms", [40, 2, 7, 27, 3001, 243, 4607, 3, 0, 1751], "version"],
    ["context.ready_ms", [40, 2, 7, 27, 3001, 243, 4607, 0, 1, 1751], "version"],
    ["context.ready_ms", [100, 2, 7, 27, 3001, 243, 4607, 0, 0, 1751], "version"],
  ]);
});
