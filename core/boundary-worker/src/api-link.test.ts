import type { MetricPoint } from "iterate/workers";
import { afterEach, expect, test, vi } from "vitest";
import { ApiLink } from "./api-link.ts";

afterEach(() => { vi.useRealTimers(); });

test("one socket measures delivered UTF-8 payloads and binary views in decimal kb/s", async () => {
  vi.useFakeTimers();
  const points: MetricPoint[] = [];
  const link = new ApiLink({ telemetry: { async writeMetrics(batch) { points.push(...batch); } } });
  const start = Date.now();
  link.lent("itx.example", false);
  link.lent("itx.client.one", true);
  link.lent("itx.another", true);
  await link.probe(async () => {
    link.download("probe");
    vi.advanceTimersByTime(29);
    link.upload("🪁");
  });
  link.upload(new Uint8Array(1000).subarray(0, 996));
  link.download(new ArrayBuffer(1995));
  vi.advanceTimersByTime(19_971);
  link.sample();
  expect(points[0]?.doubles).toEqual([29, 0.4, 0.8, 20_000, 1, 1, 1, 1, 1000, 2000, start + 20_000, start + 29]);
  expect(points[0]?.blobs?.slice(0, 3)).toEqual(["api.link", "/gadgets/live/client.one", "itx.client.one"]);
  vi.advanceTimersByTime(250);
  link.download("ok");
  link.sample(true);
  link.sample(true);
  expect(points).toHaveLength(2);
  expect(points[1]?.doubles?.slice(1, 10)).toEqual([0, 0.064, 250, 0, 1, 0, 0, 0, 2]);
  expect(points[1]?.blobs?.slice(4)).toEqual(["missing", "closed"]);
});

test("long gadget paths keep their sampling separate from root", () => {
  vi.useFakeTimers();
  const points: MetricPoint[] = [];
  const link = new ApiLink({ telemetry: { async writeMetrics(batch) { points.push(...batch); } } });
  const name = "gadget".repeat(18);
  link.lent("itx." + name, true);
  vi.advanceTimersByTime(20_000);
  link.sample();
  expect(points[0]?.blobs?.[1]).toBe("/gadgets/live/" + name);
  const key = points[0]!.indexes![0]!;
  expect(key).not.toBe("/");
  expect(key.length).toBeLessThanOrEqual(96);
});

test("an unresponsive RPC and a blocked exporter cannot fill the socket with probes or samples", async () => {
  vi.useFakeTimers();
  const never = new Promise<void>(() => {});
  const ask = vi.fn(() => never);
  const report = vi.fn(() => never);
  const link = new ApiLink({ telemetry: { writeMetrics: report } });
  for (let i = 0; i < 100; i++) {
    void link.probe(ask);
    vi.advanceTimersByTime(20_000);
    link.sample();
  }
  expect(ask).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith([expect.objectContaining({
    blobs: expect.arrayContaining(["timeout"]),
  })]);
});

test("a refused event leaves SQL usable and the next active interval can publish", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const append = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(undefined);
  const writeMetrics = vi.fn().mockResolvedValue(undefined);
  let work: Promise<unknown> | undefined;
  try {
    const link = new ApiLink({ telemetry: { writeMetrics }, mind: { append }, waitUntil(p) { work = p; } });
    link.lent("itx.example.lookup('private')", false);
    for (let i = 0; i < 4; i++) {
      if (i < 2) link.activity();
      vi.advanceTimersByTime(20_000);
      link.sample();
      await work;
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(writeMetrics).toHaveBeenCalledTimes(4);
    expect(append).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([writeMetrics.mock.calls, append.mock.calls])).not.toContain("private");
  } finally {
    warn.mockRestore();
  }
});

test("a board's root client name identifies its link without creating a gadget path", async () => {
  vi.useFakeTimers();
  const points: MetricPoint[] = [];
  const append = vi.fn().mockResolvedValue(undefined);
  const link = new ApiLink({
    telemetry: { async writeMetrics(batch) { points.push(...batch); } },
    mind: { append },
  });
  const name = "itx.clients.home_assistant_voice_preview_edition";
  link.lent(name + "('private')", false);
  link.lent(name, false);
  link.activity();
  vi.advanceTimersByTime(20_000);
  link.sample();
  expect(points[0]?.blobs?.slice(0, 3)).toEqual(["api.link", "/", name]);
  expect(append).toHaveBeenCalledWith("/", [expect.objectContaining({
    ephemeral: true, payload: expect.objectContaining({ rpcStubKey: name }),
  })]);
});
