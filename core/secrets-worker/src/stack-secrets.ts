import { codedError } from "iterate/lib";
import type { SecretDescription } from "iterate/workers";
import type { secretsConfigOf } from "./config.ts";
import { normalizeSecretRecord, type SecretRecord } from "./secrets.ts";

/** Where the two secrets may be sent: Cloudflare's Realtime API, for the SFU and for TURN. */
export const REALTIME_ORIGIN = "https://rtc.live.cloudflare.com";

export const REALTIME_SFU_PATH = "/secrets/cloudflare-realtime-sfu";
export const TURN_PATH = "/secrets/cloudflare-turn";

/** The paths whose value the stack made. */
export const STACK_SECRET_PATHS: readonly string[] = [REALTIME_SFU_PATH, TURN_PATH];

export function stackSecretOf(
  held: ReturnType<typeof secretsConfigOf>["cloudflareRealtime"],
  path: string,
): undefined | { refusal: string } | { record: SecretRecord; public: Record<string, string> } {
  const { sfu, turn } = held;
  const made:
    | { refusal: string }
    | { material: Record<string, string>; public: Record<string, string> }
    | undefined =
    path === REALTIME_SFU_PATH
      ? "refusal" in sfu
        ? sfu
        : {
            material: { appId: sfu.appId, appSecret: sfu.appSecret.exposeSecret() },
            public: { appId: sfu.appId },
          }
      : path === TURN_PATH
        ? "refusal" in turn
          ? turn
          : {
              material: { keyId: turn.keyId, apiToken: turn.apiToken.exposeSecret() },
              public: { keyId: turn.keyId },
            }
        : undefined;
  if (!made || "refusal" in made) return made;
  return {
    record: normalizeSecretRecord(made.material, { urls: [REALTIME_ORIGIN] }),
    public: made.public,
  };
}

export function stackSecretDescription(
  held: NonNullable<ReturnType<typeof stackSecretOf>>,
  path: string,
): SecretDescription {
  if ("refusal" in held) return { path, set: false, reason: held.refusal };
  const { record } = held;
  return {
    path,
    set: true,
    urls: record.urls,
    public: held.public,
    placement: record.placement,
    operations: record.operations,
    lendTo: record.lendTo,
    statementPaths: record.statementPaths,
  };
}

export const stackSecretRefusal = (path: string, verb: string) =>
  codedError(
    "FORBIDDEN",
    `secrets.${verb}: ${path} is a secret that the stack made, at its deploy: a mind reads it and uses it, and a deploy alone changes it`,
  );
