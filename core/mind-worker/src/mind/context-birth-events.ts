import type { StreamEventInput } from "iterate/stream/processor";
import { MindContract } from "./contract.ts";

// Keep the installation key stable so existing ordered contexts retain their cursor.
export const CONFIG_WAKE_EVENT = {
  type: "events.iterate.com/itx/subscription-configured",
  idempotencyKey: "itx/context-facet-replace:config:config/process-event.ts:ProcessEventFacet",
  payload: {
    name: "config",
    target: [
      "itx", "builtins", "facets",
      ["get", "config", {
        source: ["itx", ["cd", "/"], "config"],
        mainModule: "config/process-event.ts",
        className: "ProcessEventFacet",
        shared: true,
      }],
      "processEventBatch",
    ],
  },
} as const satisfies StreamEventInput;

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
