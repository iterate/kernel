// request-trace.test.ts — a host request's trace id rides its cause (`withRequestTrace`) into loaded
// code's calls, whose spans are stamped `iterate.request_trace`; it is never stored.
import { afterEach, expect, test, vi } from "vitest";
import { ITERATE_CAUSE_HEADER } from "iterate/lib";
import { causeHeader, newChain, parseCause, storedCause } from "./cause.ts";
import { requestForLoadedCode } from "./context/rpc-stubs.ts";
import { stampActiveSpan, withRequestTrace } from "./handoff.ts";
import { defineItxHost } from "./host.ts";

const TRACE = "1deef8d265218a6eae63fcb438419ea0";
const SPAN = "d5188becd49050fb";

// this test's Worker has no tracing: the span that a sampled request would have is given here
const active = vi.hoisted(() => ({ span: undefined as unknown }));
vi.mock("cloudflare:workers", async (original) => ({
  ...(await original<object>()),
  tracing: { getActiveSpan: () => active.span },
}));
afterEach(() => void (active.span = undefined));

defineItxHost({ firstPartyFacets: {} });

test("a host request's chain begins at the host, sampled or not; a sampled one carries its trace id", () => {
  const attributes: Record<string, unknown> = {};
  active.span = {
    spanContext: () => ({ traceId: TRACE, spanId: SPAN, traceFlags: 1 }),
    setAttributes: (set: Record<string, unknown>) => Object.assign(attributes, set),
  };
  const begun = withRequestTrace(undefined);
  expect(begun).toMatchObject({ trace: TRACE, depth: 0 });
  expect(begun!.chain).toContain("with a request");
  const resumed = withRequestTrace({ chain: "c", depth: 2 });
  expect(resumed).toEqual({ chain: "c", depth: 2, trace: TRACE });
  // the span of a call under that cause is stamped with the id alone
  stampActiveSpan("/", { principal: null, app: true, config: true, cause: resumed });
  expect(attributes["iterate.request_trace"]).toBe(TRACE);
  active.span = undefined;
  const unsampled = withRequestTrace(undefined);
  expect(unsampled).toMatchObject({ depth: 0 });
  expect(unsampled).not.toHaveProperty("trace");
  expect(unsampled.chain).toContain("with a request");
  expect(withRequestTrace({ chain: "c", depth: 2 })).toEqual({ chain: "c", depth: 2 });
});

test("the trace id crosses a hop in the mark and as an object, a malformed one is none, and no event keeps it", () => {
  const cause = { chain: "c", depth: 1, hops: 0, trace: TRACE };
  expect(parseCause(causeHeader(cause))).toMatchObject({ trace: TRACE });
  expect(parseCause({ chain: "c", depth: 1, trace: TRACE })).toMatchObject({ trace: TRACE });
  expect(parseCause({ chain: "c", depth: 1, trace: "not-hex" })).not.toHaveProperty("trace");
  expect(storedCause(cause)).not.toHaveProperty("trace");
});

test("the config's first call under a host request is as deep as it was when loaded code began the chain", () => {
  // before: the config's first call with no cause began a chain of its own (ItxEntrypoint `#caller`)
  const before = parseCause(newChain("loaded code"))!;
  // after: the host's chain goes to the config on its Request, and the config's calls carry it on
  const request = requestForLoadedCode(["https://dash.example.com/"], { principal: null }, withRequestTrace(undefined));
  const carried = parseCause(JSON.parse(request.headers.get(ITERATE_CAUSE_HEADER)!))!;
  expect({ depth: carried.depth, hops: carried.hops }).toEqual({ depth: before.depth, hops: before.hops });
});
