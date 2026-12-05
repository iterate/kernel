// worker-asker-sdk.ts — what loaded code imports in ../worker-asker.test.ts, as ONE module: the
// hosts that wrap it and the sdk's `onBehalfOf()` and `callerPath()` read the same call, as they
// do in the platform's own bundle of iterate/sdk (core/lib/src/publication-check/module-resolution.ts).
export { hosts } from "../../../../lib/src/sdk/loaded-worker.ts";
export { callerPath, onBehalfOf } from "../../../../lib/src/sdk/index.ts";
