import { contextAt, type Caller } from "core-itx";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";

export const appendAsPlatform = async (
  path: string,
  events: StreamEventInput[],
  signer?: Caller["signer"],
) =>
  (await contextAt(path).invoke(["itx", "builtins", ["append", ...events]], [], {
    principal: null,
    platform: true,
    signer,
  })) as StreamEvent[];
