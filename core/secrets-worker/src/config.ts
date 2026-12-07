import { redacted } from "iterate/app-config";
import { mindConfigOf } from "iterate/mind-config";
import { z } from "zod";

const own = {
  atRestKey: redacted(z.string().min(1)),
  cloudflareRealtime: z.strictObject({
    sfu: z.union([
      z.strictObject({ appId: z.string().min(1), appSecret: redacted(z.string().min(1)) }),
      z.strictObject({ refusal: z.string() }),
    ]),
    turn: z.union([
      z.strictObject({ keyId: z.string().min(1), apiToken: redacted(z.string().min(1)) }),
      z.strictObject({ refusal: z.string() }),
    ]),
  }),
};

export const secretsConfigOf = (env: object) => mindConfigOf(env, own);
