import * as v from "valibot";

export const WorkerManifest = v.object({
  generation: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  modules: v.record(
    v.string(),
    v.object({
      identity: v.pipe(v.string(), v.minLength(1)),
      classes: v.array(v.string()),
      loadError: v.optional(v.string()),
    }),
  ),
});
export type WorkerManifest = v.InferOutput<typeof WorkerManifest>;
