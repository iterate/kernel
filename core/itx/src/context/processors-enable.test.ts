// processors.enable decides by what the row would run: a changed source under the same cacheKey is
// a changed row, and the same spec again appends nothing (./built-ins.ts `processors.enable`).
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { CoreContract, reduceCoreEventBatch } from "../stream/core-processor.ts";
import { buildBuiltIns, type BuildBuiltInsDeps } from "./built-ins.ts";

defineItxHost({ firstPartyFacets: {} });

function contextWithProcessors() {
  let state = CoreContract.initialState();
  const appended: StreamEvent[] = [];
  const builtIns = buildBuiltIns({
    path: "/box",
    iterateContextName: "/box",
    caller: () => ({ principal: null, platform: true }),
    context: () => ({
      append: async (...events: StreamEventInput[]) => {
        const committed = events.map(
          (event) =>
            ({ ...event, path: "/box", offset: appended.length + 1, source: {} }) as StreamEvent,
        );
        appended.push(...committed);
        state = reduceCoreEventBatch(committed, state, (error) => {
          throw error;
        });
        return committed;
      },
    }),
    subscriptions: { get: (name: string) => state.subscriptions[name] },
    facets: {},
  } as unknown as BuildBuiltInsDeps) as {
    processors: { enable(name: string, spec: object): Promise<unknown> };
  };
  return { processors: builtIns.processors, appended };
}

const files = (body: string) => ({ "package.json": '{"main":"rows.js"}', "rows.js": body });

test("a changed producer under the same cacheKey is enabled again; the same spec is not", async () => {
  const { processors, appended } = contextWithProcessors();
  const spec = { className: "Rows", cacheKey: "v1", source: "itx.app.files({ only: ['a'] })" };
  await processors.enable("rows", spec);
  await processors.enable("rows", spec);
  expect(appended).toHaveLength(1);
  await processors.enable("rows", { ...spec, source: "itx.app.files({ only: ['b'] })" });
  expect(appended).toHaveLength(2);
});

test("changed files under the same cacheKey are enabled again; the same files are not", async () => {
  const { processors, appended } = contextWithProcessors();
  const spec = { className: "Rows", cacheKey: "v1", source: files("export class Rows {}") };
  await processors.enable("rows", spec);
  await processors.enable("rows", { ...spec, source: files("export class Rows {}") });
  expect(appended).toHaveLength(1);
  await processors.enable("rows", { ...spec, source: files("export class Rows { a() {} }") });
  expect(appended).toHaveLength(2);
});
