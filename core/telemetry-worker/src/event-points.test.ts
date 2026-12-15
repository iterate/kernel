import assert from "node:assert/strict";
import { test } from "node:test";
import { eventPoints } from "./event-points.ts";

test("event counters keep exact paths across the sampling key limit", () => {
  const paths = ["/" + "a".repeat(95), "/" + "a".repeat(96), "/" + "🪁".repeat(24)];
  const { points, dropped } = eventPoints(
    paths.map((path) => ({ path, type: "message", payload_bytes: 13 })),
  );
  assert.equal(dropped, 0);
  assert.deepEqual(points.map((p) => p.blobs[1]), paths);
  assert.equal(points[0]?.indexes[0], paths[0]);
  for (const { indexes, doubles } of points) {
    assert.ok(Buffer.byteLength(indexes[0]!) <= 96);
    assert.deepEqual(doubles, [1, 13]);
  }
});
