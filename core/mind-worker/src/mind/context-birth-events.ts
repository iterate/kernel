import type { StreamEventInput } from "iterate/stream/processor";
import type { ContextFacetConfig } from "../config.ts";
import { MindContract } from "./contract.ts";

// Spelled at the fixed point (`itx.builtins`) so no rule of the context can mask or re-point it.
export const MIND_CONTEXT_BIRTH_EVENTS = [
  {
    type: "events.iterate.com/itx/subscription-configured",
    payload: {
      name: "config",
      target: "itx.builtins.cd('/').config.deliverEvent",
      afterOffset: 0,
      ordered: false,
    },
  },
] as const;

export function mindContextBirthEvents(
  contextFacets: readonly ContextFacetConfig[] | undefined,
): readonly StreamEventInput[] {
  if (contextFacets?.some((f) => f.name === "config")) return [];
  return MIND_CONTEXT_BIRTH_EVENTS;
}

export function contextFacetWakeEvents(
  contextFacets: readonly ContextFacetConfig[] | undefined,
): StreamEventInput[] {
  if (!contextFacets || contextFacets.length === 0) return [];
  return contextFacets.map((facet) => {
    const prefix = facet.replace ? "itx/context-facet-replace:" : "itx/context-facet:";
    return {
      type: "events.iterate.com/itx/subscription-configured",
      idempotencyKey: `${prefix}${facet.name}:${facet.mainModule}:${facet.className}`,
      payload: {
        name: facet.name,
        target: [
          "itx",
          "builtins",
          "facets",
          [
            "get",
            facet.name,
            {
              source: ["itx", ["cd", "/"], "config"],
              mainModule: facet.mainModule,
              className: facet.className,
              shared: true,
            },
          ],
          "processEventBatch",
        ],
        ...(facet.consumes && { consumes: facet.consumes }),
      },
    };
  });
}

export const rootBirthEvents = () =>
  [
    {
      type: "events.iterate.com/itx/subscription-configured",
      payload: {
        name: "mind",
        target: ["itx", "builtins", "facets", ["get", "mind"], "processEventBatch"],
        consumes: [...MindContract.consumes, "events.iterate.com/itx/woken"],
      },
    },
    { type: "events.iterate.com/mind/create-requested", payload: {} },
  ] as const;
