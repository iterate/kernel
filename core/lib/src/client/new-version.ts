import * as z from "zod";
import { errorCode } from "../lib.ts";

const LaterVersionCreated = z.object({
  type: z.literal("events.iterate.com/itx/created"),
  payload: z.object({ version: z.number() }),
});

export function versionStartedBy(event: unknown): number | undefined {
  const parsed = LaterVersionCreated.safeParse(event);
  return parsed.success ? parsed.data.payload.version : undefined;
}

export const STARTED_OVER_TYPES = [
  "events.iterate.com/itx/started-over",
  "events.iterate.com/itx/version-ended",
] as const;

const UnavailableError = z.object({ data: z.object({ retryAfterMs: z.number() }) });

export async function retryWhileUnavailable<T>(
  call: () => Promise<T>,
  stop: () => boolean,
): Promise<T | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (errorCode(error) !== "UNAVAILABLE" || attempt >= 30) throw error;
      const asked = UnavailableError.safeParse(error);
      await new Promise((resolve) =>
        setTimeout(resolve, asked.success ? asked.data.data.retryAfterMs : 1000),
      );
      if (stop()) return undefined;
    }
  }
}
