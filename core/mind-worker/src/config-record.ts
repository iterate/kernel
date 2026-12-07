import { sha256Hex } from "core-itx";
import { mindWorkerConfigOf } from "./config.ts";
import type { Env } from "./env.ts";
import { appendAsPlatform } from "./platform-append.ts";

const LAST_RECORDED = "mind/configured:last-recorded-hash";

let recorded = false;

export async function configRecorded(env: Env): Promise<void> {
  if (recorded) return;
  try {
    await record(env);
    recorded = true;
  } catch (error) {
    console.info({
      event: "mind.config-not-recorded",
      namespace: "mind",
      message: "the mind Worker's config was not compared with the one last recorded on the mind's log",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function record(env: Env): Promise<void> {
  const config: Record<string, unknown> = JSON.parse(JSON.stringify(mindWorkerConfigOf(env)));
  const hash = await sha256Hex(JSON.stringify(config));
  if ((await env.MIND_KV.get(LAST_RECORDED)) === hash) return;
  await appendAsPlatform("/", [
    {
      type: "events.iterate.com/mind/configured",
      idempotencyKey: `mind/configured:${hash}:${env.CF_VERSION_METADATA.id}`,
      payload: config,
    },
  ]);
  await env.MIND_KV.put(LAST_RECORDED, hash);
}
