import { controlPlaneOriginOf, zoneOf } from "iterate/mind-config";
import { authConfigOf } from "./config.ts";
import { honouredNext } from "./key-rules.ts";
import { mindHomeOf } from "./mind-mark.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      ITERATE: string;
      ITERATE__SIGNING_KEY: string;
      DB: D1Database;
      OAUTH_KV: KVNamespace;
      SEND_EMAIL: SendEmail;
    }
  }
}

export type Env = Cloudflare.Env;

export const configOf = (env: Env) => authConfigOf(env);

export const issuerOf = (env: Env) => controlPlaneOriginOf(configOf(env));

export async function homeOf(env: Env): Promise<string> {
  return (await mindHomeOf(env)) || homepageOf(env);
}

export function homepageOf(env: Env) {
  const config = configOf(env);
  return `https://${zoneOf(config, config.controlPlaneHostname)}/`;
}

export function explicitFirstPasskeyNext(raw: string | null, env: Env): string | null {
  const honoured = honouredNext(raw, configOf(env));
  return honoured && honoured !== `${issuerOf(env)}/` ? honoured : null;
}
