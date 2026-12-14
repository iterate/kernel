import { redacted } from "iterate/app-config";
import { mindConfigOf } from "iterate/mind-config";
import * as v from "valibot";

const own = {
  atRestKey: redacted(v.pipe(v.string(), v.minLength(1))),
  cloudflareRealtime: v.strictObject({
    sfu: v.union([
      v.strictObject({ appId: v.pipe(v.string(), v.minLength(1)), appSecret: redacted(v.pipe(v.string(), v.minLength(1))) }),
      v.strictObject({ refusal: v.string() }),
    ]),
    turn: v.union([
      v.strictObject({ keyId: v.pipe(v.string(), v.minLength(1)), apiToken: redacted(v.pipe(v.string(), v.minLength(1))) }),
      v.strictObject({ refusal: v.string() }),
    ]),
  }),
};

export const secretsConfigOf = (env: object) => mindConfigOf(env, own);
