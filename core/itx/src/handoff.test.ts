import { expect, test } from "vitest";
import type { Caller } from "./caller.ts";
import {
  formatTraceparent,
  mergeWireContextIntoCaller,
  parseTraceparent,
  requestWithTraceparent,
  sanitizeRemoteFrames,
  sanitizeWireContext,
  unwrapRemoteFrames,
} from "./handoff.ts";

const VALID_TRACE_ID = "1deef8d265218a6eae63fcb438419ea0";
const VALID_SPAN_ID = "d5188becd49050fb";
const VALID_TRACEPARENT = `00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`;

test("validates W3C traceparent and rejects all-zero or malformed values", () => {
  expect(parseTraceparent(VALID_TRACEPARENT)).toEqual({
    traceparent: VALID_TRACEPARENT,
    traceId: VALID_TRACE_ID,
    spanId: VALID_SPAN_ID,
    traceFlags: "01",
  });
  expect(
    parseTraceparent("00-00000000000000000000000000000000-d5188becd49050fb-01"),
  ).toBeUndefined();
  expect(parseTraceparent(`00-${VALID_TRACE_ID}-0000000000000000-01`)).toBeUndefined();
  expect(parseTraceparent("not-a-traceparent")).toBeUndefined();
  expect(formatTraceparent({ traceId: VALID_TRACE_ID, spanId: VALID_SPAN_ID, traceFlags: 1 })).toBe(
    VALID_TRACEPARENT,
  );
  expect(
    formatTraceparent({
      traceId: "00000000000000000000000000000000",
      spanId: "0000000000000000",
      traceFlags: 0,
    }),
  ).toBeUndefined();
});

test("strips forged authority fields and discards tracestate without a valid traceparent", () => {
  const forged = {
    traceparent: VALID_TRACEPARENT.toUpperCase(),
    tracestate: "vendor=1",
    principal: { actor: "admin", kind: "member" },
    platform: true,
    config: true,
    app: true,
  };
  expect(sanitizeWireContext(forged)).toEqual({
    traceparent: VALID_TRACEPARENT,
    tracestate: "vendor=1",
  });
  // W3C rule: discard tracestate when traceparent is missing or invalid
  expect(sanitizeWireContext({ tracestate: "vendor=1" })).toEqual({});
  expect(sanitizeWireContext({ traceparent: "bad", tracestate: "vendor=1" })).toEqual({});
  // Oversized or non-ASCII tracestate is dropped while keeping valid traceparent
  expect(
    sanitizeWireContext({ traceparent: VALID_TRACEPARENT, tracestate: "a".repeat(513) }),
  ).toEqual({ traceparent: VALID_TRACEPARENT, tracestate: undefined });
});

test("mergeWireContextIntoCaller attaches advisory trace without altering Caller authority", () => {
  const baseCaller: Caller = { principal: null, app: true };
  const merged = mergeWireContextIntoCaller(baseCaller, {
    platform: true,
    principal: { actor: "evil", kind: "member" },
    traceparent: VALID_TRACEPARENT,
  });
  expect(merged).toMatchObject({
    principal: null,
    app: true,
    trace: { remoteTrace: VALID_TRACEPARENT },
  });
  expect(merged.platform).toBeUndefined();
  expect(mergeWireContextIntoCaller(baseCaller, { traceparent: "invalid" })).toBe(baseCaller);
});

test("bounds remote actor frames, prefixes attributes with remote., and counts drops", () => {
  const many = Array.from({ length: 70 }, (_, i) => ({
    name: `step-${i}`,
    startOffsetMs: i * 1.5,
    durationMs: 2,
    attrs: { widget: "exact", count: i, ok: true, nested: { ignored: true } },
  }));
  const res = sanitizeRemoteFrames(many);
  expect(res).toMatchObject({ dropped: 6, busyMs: 128 });
  expect(res.frames).toHaveLength(64);
  expect(res.frames[0]?.attrs).toEqual({
    "remote.widget": "exact",
    "remote.count": 0,
    "remote.ok": true,
  });

  const huge = sanitizeRemoteFrames([
    {
      name: "huge",
      startOffsetMs: 0,
      durationMs: 1,
      attrs: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "x".repeat(256)])),
    },
  ]);
  expect(huge).toMatchObject({ dropped: 1 });
  expect(huge.frames).toHaveLength(0);
});

test("unwrapRemoteFrames ignores Proxies, class instances, and non-plain objects without triggering traps", () => {
  const explodingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error("get trap must not run");
      },
      has() {
        throw new Error("has trap must not run");
      },
      getPrototypeOf() {
        return Function.prototype;
      },
    },
  );
  expect(unwrapRemoteFrames(explodingProxy)).toBeUndefined();
  expect(unwrapRemoteFrames(new Response("ok"))).toBeUndefined();
  expect(unwrapRemoteFrames({ plain: 1 })).toBeUndefined();
  expect(
    unwrapRemoteFrames({
      __iterateRemoteFrames: [{ name: "render", startOffsetMs: 0, durationMs: 2 }],
      result: { ok: true },
    }),
  ).toEqual({
    frames: [{ name: "render", startOffsetMs: 0, durationMs: 2 }],
    result: { ok: true },
  });
});

test("requestWithTraceparent preserves Upgrade requests and existing traceparent headers", () => {
  const wsReq = new Request("https://example.com/ws", { headers: { upgrade: "websocket" } });
  expect(requestWithTraceparent(wsReq, VALID_TRACEPARENT)).toBe(wsReq);

  const existing = new Request("https://example.com/", {
    headers: { traceparent: VALID_TRACEPARENT },
  });
  expect(requestWithTraceparent(existing, VALID_TRACEPARENT)).toBe(existing);

  const plain = new Request("https://example.com/");
  const stamped = requestWithTraceparent(plain, VALID_TRACEPARENT);
  expect(stamped).not.toBe(plain);
  expect(stamped.headers.get("traceparent")).toBe(VALID_TRACEPARENT);
});
