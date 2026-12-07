import { z } from "zod";

export const WorkerManifest = z.object({
  generation: z.number().int().positive(),
  modules: z.record(
    z.string(),
    z.object({
      identity: z.string().min(1),
      classes: z.array(z.string()),
      loadError: z.string().optional(),
    }),
  ),
});
export type WorkerManifest = z.infer<typeof WorkerManifest>;
