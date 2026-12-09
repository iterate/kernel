// A facet's calls of a sibling go on the line that the room lent, and through the room once it
// fails.
import { expect, test, vi } from "vitest";
import type { InvokeHandle } from "iterate/expression";
import { defineItxHost } from "../host.ts";
import { linedFacetHandle } from "./facet-line.ts";
import { implicitRootsAt, leftToTheBuiltIn } from "./itx-expression-rewriting.ts";

defineItxHost({ firstPartyFacets: {} });

test("a method call goes on the line, which the room renews after half its lease", async () => {
  vi.useFakeTimers();
  const sent: string[] = [];
  const lent = (n: number) => ({
    lease: {
      line: {
        call: async (_cause: unknown, [[, said]]: [string, unknown][]) => {
          if (said === "boom") throw new Error("the hub restarted");
          sent.push(`line ${n}`);
        },
      },
      ttlMs: 5_000,
    },
    release: () => void sent.push(`released ${n}`),
  });
  let leases = 1;
  const handle = linedFacetHandle(lent(1), {
    viaRoom: async (steps) => void sent.push(`room ${JSON.stringify(steps)}`),
    viaLine: async (line, steps) => await line.call(undefined, steps as never),
    renew: async () => lent(++leases),
  }) as InvokeHandle;

  await handle.invoke([["speak", 1]]);
  await handle.invoke([["fetch", "https://hub.invalid/"]]);
  vi.advanceTimersByTime(2_500);
  await handle.invoke([["speak", 2]]);
  await handle.invoke([["speak", 3]]);
  await expect(handle.invoke([["speak", "boom"]])).rejects.toThrow("the hub restarted");
  await handle.invoke([["speak", 4]]);
  vi.useRealTimers();

  expect(sent).toEqual([
    "line 1",
    'room [["fetch","https://hub.invalid/"]]',
    "line 1",
    "released 1",
    "line 2",
    "released 2",
    'room [["speak",4]]',
  ]);
});

test("no line while a rule stands between the facets", () => {
  const roots = implicitRootsAt("/room");
  const get: ["itx", "facets", ["get", string]] = ["itx", "facets", ["get", "hub"]];
  expect(leftToTheBuiltIn([], get, roots)).toBe(true);
  expect(
    leftToTheBuiltIn(
      [{ match: ["itx", "facets", ["get", "hub"], "speak"], target: null }],
      get,
      roots,
    ),
  ).toBe(false);
  expect(
    leftToTheBuiltIn(
      [{ match: ["itx", "facets", ["get", "hub"]], target: ["itx", "facets", ["get", "other"]] }],
      get,
      roots,
    ),
  ).toBe(false);
});
