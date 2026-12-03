import { expect, test } from "vitest";
import { ContextFacetConfig } from "../config.ts";
import {
  MIND_CONTEXT_BIRTH_EVENTS,
  contextFacetWakeEvents,
  mindContextBirthEvents,
} from "./context-birth-events.ts";

test("without contextFacets, birth events keep the legacy config fan-out row and wake events are empty", () => {
  expect(mindContextBirthEvents(undefined)).toEqual(MIND_CONTEXT_BIRTH_EVENTS);
  expect(contextFacetWakeEvents(undefined)).toEqual([]);
});

test("a config contextFacet omits the legacy config birth row and emits a shared-facet wake event", () => {
  const facets = [
    ContextFacetConfig.parse({
      name: "config",
      mainModule: "config/process-event.ts",
      className: "ProcessEventFacet",
      replace: true,
    }),
  ];
  expect(mindContextBirthEvents(facets)).toEqual([]);
  const wakes = contextFacetWakeEvents(facets);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toEqual({
    type: "events.iterate.com/itx/subscription-configured",
    idempotencyKey: "itx/context-facet-replace:config:config/process-event.ts:ProcessEventFacet",
    payload: {
      name: "config",
      target: [
        "itx",
        "builtins",
        "facets",
        [
          "get",
          "config",
          {
            source: ["itx", ["cd", "/"], "config"],
            mainModule: "config/process-event.ts",
            className: "ProcessEventFacet",
            shared: true,
          },
        ],
        "processEventBatch",
      ],
    },
  });
});

test("a non-config contextFacet keeps the config birth row and emits a non-replacing wake event with consumes", () => {
  const facets = [
    ContextFacetConfig.parse({
      name: "interests",
      mainModule: "config/interest-facet.ts",
      className: "InterestFacet",
      consumes: ["events.iterate.com/agent/context-added"],
    }),
  ];
  expect(mindContextBirthEvents(facets)).toEqual(MIND_CONTEXT_BIRTH_EVENTS);
  const wakes = contextFacetWakeEvents(facets);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]!.idempotencyKey).toBe(
    "itx/context-facet:interests:config/interest-facet.ts:InterestFacet",
  );
  expect((wakes[0]!.payload as { consumes?: string[] }).consumes).toEqual([
    "events.iterate.com/agent/context-added",
  ]);
});
