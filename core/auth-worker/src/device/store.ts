import * as v from "valibot";
import { RequestedFrom, sha256Hex } from "./protocol.ts";

export const DeviceRequest = v.object({
  // pending → confirmed → approved → redeemed, or → ended with the error its next poll answers
  status: v.picklist(["pending", "confirmed", "approved", "redeemed", "ended"]),
  clientId: v.string(),
  clientName: v.string(),
  logoUri: v.optional(v.string()),
  model: v.optional(v.string()),
  resource: v.string(),
  requestedFrom: RequestedFrom,
  createdAt: v.pipe(v.number(), v.finite()), // epoch ms
  expiresAt: v.pipe(v.number(), v.finite()),
  // the only person whose consent counts
  confirmedBy: v.optional(v.string()),
  code: v.optional(v.string()),
  grant: v.optional(v.object({ userId: v.string(), grantId: v.string() })),
  error: v.optional(v.string()),
  description: v.optional(v.string()),
  letIn: v.optional(
    v.object({
      seconds: v.pipe(v.number(), v.safeInteger()),
      reason: v.string(),
      signer: v.optional(v.object({ actor: v.string(), label: v.string(), key: v.string() })),
    }),
  ),
});
export type DeviceRequest = v.InferOutput<typeof DeviceRequest>;

// A row outlives its code, so a late poll reads `expired_token`. KV refuses an expiry under 60 s away.
const ROW_GRACE_SECONDS = 60;
const expirationOf = (request: DeviceRequest) =>
  Math.max(
    Math.ceil(request.expiresAt / 1000) + ROW_GRACE_SECONDS,
    Math.ceil(Date.now() / 1000) + ROW_GRACE_SECONDS,
  );

export function deviceStore(kv: KVNamespace) {
  const userKey = async (userCode: string) => `device-user:${await sha256Hex(userCode)}`;
  const store = {
    async start(key: string, userCode: string, request: DeviceRequest) {
      const byUser = await userKey(userCode);
      if (await kv.get(byUser)) return false;
      await store.put(key, request);
      await kv.put(byUser, key, { expiration: expirationOf(request) });
      return true;
    },

    async byKey(key: string): Promise<DeviceRequest | null> {
      const value = await kv.get(`device:${key}`);
      return value ? v.parse(DeviceRequest, JSON.parse(value)) : null;
    },

    async byUserCode(userCode: string) {
      const key = await kv.get(await userKey(userCode));
      const request = key ? await store.byKey(key) : null;
      return key && request ? { key, request } : null;
    },

    async put(key: string, request: DeviceRequest) {
      await kv.put(`device:${key}`, JSON.stringify(request), {
        expiration: expirationOf(request),
      });
    },

    // Only a poll in time is written: KV takes one write a second for a key.
    async polledWithin(key: string, seconds: number) {
      const last = Number(await kv.get(`device-poll:${key}`));
      if (last > Date.now() - seconds * 1000) return true;
      await kv.put(`device-poll:${key}`, String(Date.now()), {
        expirationTtl: ROW_GRACE_SECONDS,
      });
      return false;
    },
  };
  return store;
}
