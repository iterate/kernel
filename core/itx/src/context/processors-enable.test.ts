// processors.enable decides by what the row would run: a changed source under the same cacheKey is
// a changed row, and the same spec again appends nothing (./built-ins.ts `processors.enable`).
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import { expect, test, vi } from "vitest";
import { defineItxHost } from "../host.ts";
import { CoreContract, reduceCoreEventBatch } from "../stream/core-processor.ts";
import { buildBuiltIns, type BuildBuiltInsDeps } from "./built-ins.ts";

defineItxHost({ firstPartyFacets: {} });

function contextWithProcessors() {
  let state = CoreContract.initialState();
  const appended: StreamEvent[] = [];
  const invokeAs = vi.fn(async () => JSON.stringify({
    iterate: { facets: { rows: { className: "Rows" }, other: { className: "Other" } } },
  }));
  const builtIns = buildBuiltIns({
    invokeAs,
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
    processors: {
      enable(name: string, spec: object): Promise<unknown>;
      enableIfAbsent(name: string, spec: object): Promise<{ name: string; enabled: boolean }>;
    };
    append(...events: StreamEventInput[]): Promise<unknown>;
  };
  return { processors: builtIns.processors, append: builtIns.append, appended, invokeAs };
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

const repo = { repo: "/repos/example", facet: "rows", commitOid: "a".repeat(40) };

test("enableIfAbsent leaves private hosted and custom subscriptions untouched without repo access", async () => {
  const { processors, append, appended, invokeAs } = contextWithProcessors();
  await processors.enable("hosted", { className: "Private", source: "itx.private.files()" });
  await append({
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name: "custom", target: ["itx", "custom", "receive"] },
  });
  for (const name of ["hosted", "custom"])
    expect(await processors.enableIfAbsent(name, repo)).toEqual({ name, enabled: false });
  expect(invokeAs).not.toHaveBeenCalled();
  expect(appended).toHaveLength(2);
});

test("two simultaneous repo installs produce just one subscription", async () => {
  const { processors, appended, invokeAs } = contextWithProcessors();
  const results = await Promise.all([
    processors.enableIfAbsent("rows", repo),
    processors.enableIfAbsent("rows", { ...repo, facet: "other" }),
  ]);
  expect(invokeAs).toHaveBeenCalledTimes(2);
  expect(results.map(result => result.enabled).sort()).toEqual([false, true]);
  expect(appended).toHaveLength(1);
  expect(JSON.stringify(appended[0].payload)).toContain(results[0].enabled ? "Rows" : "Other");
});

test("a custom subscription installed during repo lookup wins", async () => {
  const { processors, append, appended, invokeAs } = contextWithProcessors();
  const manifest = Promise.withResolvers<string>();
  invokeAs.mockReturnValueOnce(manifest.promise);
  const pending = processors.enableIfAbsent("rows", repo);
  await append({
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name: "rows", target: ["itx", "custom", "receive"] },
  });
  manifest.resolve(JSON.stringify({ iterate: { facets: { rows: { className: "Rows" } } } }));
  expect(await pending).toEqual({ name: "rows", enabled: false });
  expect(appended).toHaveLength(1);
});
