export { sha256Hex } from "iterate/acts";
import * as v from "valibot";
import { noStoreJson } from "../util.ts";

export const DEVICE_AUTHORIZATION_PATH = "/oauth2/device_authorization";
export const VERIFICATION_PATH = "/oauth2/device";
export const CALLBACK_PATH = "/oauth2/device/callback";
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// RFC 8628 §5.4's advice against a code someone else sent. The CLI waits no longer.
export const DEVICE_CODE_SECONDS = 300;
// RFC 8628 §3.2's default.
export const POLL_INTERVAL_SECONDS = 5;

export function newUserCode() {
  let letters = "";
  while (letters.length < 8)
    for (const byte of crypto.getRandomValues(new Uint8Array(16)))
      if (byte < 240 && letters.length < 8) letters += "BCDFGHJKLMNPQRSTVWXZ"[byte % 20];
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

// Any character but case, spaces and dashes is refused, never dropped: a typo is not another code.
export function normalizeUserCode(typed: string): string | null {
  const letters = typed.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/.test(letters)) return null;
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

export const DeviceRegistration = v.object({
  logo_uri: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(512))), undefined),
  client_name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))),
  token_endpoint_auth_method: v.literal("none"),
  grant_types: v.pipe(
    v.array(v.string()),
    v.check((grants) => grants.includes(DEVICE_CODE_GRANT)),
  ),
});

// The library refuses a token with less than a minute left, and the exchange comes after the approval.
export const LET_IN_MIN_SECONDS = 300;
export const LET_IN_MAX_SECONDS = 86400;
export const LET_IN_WAIT_SECONDS = 3600;

export const DeviceAuthorizationForm = v.pipe(
  v.object({
    client_id: v.pipe(v.string(), v.minLength(1)),
    scope: v.optional(v.string(), "iterate"),
    device_model: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_]{0,63}$/))), undefined),
    resource: v.pipe(v.string(), v.minLength(1)),
    access_seconds: v.optional(
      v.pipe(
        v.unknown(),
        v.transform(Number),
        v.pipe(v.number(), v.finite()),
        v.safeInteger(),
        v.minValue(LET_IN_MIN_SECONDS),
        v.maxValue(LET_IN_MAX_SECONDS),
      ),
    ),
    reason: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300))),
    signed: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(16384))),
  }),
  v.check((form) => !form.access_seconds === !form.reason && (!form.signed || !!form.reason)),
);

// Shown with the request, never appended.
export const LET_IN_STATEMENT_TYPE = "events.iterate.com/cloud/let-in-request-signed";

export const DevicePollForm = v.object({
  grant_type: v.literal(DEVICE_CODE_GRANT),
  device_code: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  client_id: v.pipe(v.string(), v.minLength(1)),
});

// Read as bytes: workerd logs a warning for `.text()` on a form.
export async function formOf(request: Request) {
  return Object.fromEntries(
    new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer())),
  );
}

export const oauthError = (error: string, description: string, status = 400) =>
  noStoreJson({ error, error_description: description }, status);

export const RequestedFrom = v.fallback(
  v.object({ city: v.optional(v.string()), country: v.optional(v.string()) }),
  () => ({}),
);
