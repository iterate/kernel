import { waitUntil } from "cloudflare:workers";
import { reportIssue } from "iterate/lib";
import { zoneOf } from "iterate/mind-config";
import { z } from "zod";
import { configOf, type Env } from "./env.ts";
import { honouredNext } from "./key-rules.ts";
import { text } from "./pages.ts";

const PROFILE_PATH = "/.well-known/iterate-profile";

const KEY = "iterate-mind-mark";
const PROFILE_MAX_BYTES = 20_000;

export type MindMark = { html: string; origin: string };

type Kept = { icon: string | null; home?: string | null; askAfter: number };

export async function mindMarkOf(env: Env): Promise<MindMark | null> {
  return shown(env).catch((error) => {
    reportIssue("mind-mark.failed", error);
    return null;
  });
}

export async function mindHomeOf(env: Env): Promise<string | null> {
  return keptProfile(env)
    .then(({ kept }) => homeAt(kept.home ?? null, env))
    .catch((error) => {
      reportIssue("mind-mark.failed", error);
      return null;
    });
}

async function keptProfile(env: Env): Promise<{ kept: Kept; origin: string }> {
  const config = configOf(env);
  const origin = `https://${zoneOf(config, config.controlPlaneHostname) || config.zones[0]}`;
  let kept = await env.OAUTH_KV.get<Kept>(KEY, "json");
  if (!kept) kept = await read(env, origin, null);
  else if (kept.askAfter <= Date.now())
    waitUntil(read(env, origin, kept).catch((error) => reportIssue("mind-mark.failed", error)));
  return { kept, origin };
}

async function shown(env: Env): Promise<MindMark | null> {
  const { kept, origin } = await keptProfile(env);
  const icon = kept.icon && iconAt(kept.icon, origin);
  if (!icon) return null;
  return {
    html: `<div class="tile" data-mind-mark="icon"><img src="${text(icon)}" alt="" referrerpolicy="no-referrer"></div>`,
    origin,
  };
}

async function read(env: Env, origin: string, last: Kept | null): Promise<Kept> {
  const heard = await fetch(`${origin}${PROFILE_PATH}`, {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(2000),
  })
    .then(async (answer) => {
      if (answer.status === 404) return { icon: null, home: null };
      if (answer.status !== 200) return null;
      const profile = await textUpTo(answer, PROFILE_MAX_BYTES);
      if (!profile) return null;
      const said = z
        .object({
          icon: z.string().max(2048).nullable().optional(),
          home: z.string().max(2048).nullable().optional(),
        })
        .safeParse(JSON.parse(profile));
      return said.success
        ? {
            icon: said.data.icon ? iconAt(said.data.icon, origin) : null,
            home: said.data.home ? homeAt(said.data.home, env) : null,
          }
        : null;
    })
    .catch(() => null);
  const kept: Kept = heard
    ? { ...heard, askAfter: Date.now() + 5 * 60_000 }
    : { icon: last?.icon || null, home: last?.home ?? null, askAfter: Date.now() + 60_000 };
  await env.OAUTH_KV.put(KEY, JSON.stringify(kept), { expirationTtl: 24 * 3600 }).catch((error) =>
    reportIssue("mind-mark.not-kept", error),
  );
  return kept;
}

/** The answer's text, read up to `maxBytes` and no further: null for a longer one, whose rest is
 *  not read. The profile is anyone's to write, so its length is not trusted. */
async function textUpTo(answer: Response, maxBytes: number): Promise<string | null> {
  if (!answer.body) return "";
  const reader = answer.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

function iconAt(icon: string, origin: string): string | null {
  if (!URL.canParse(icon)) return null;
  const url = new URL(icon);
  return url.origin === origin && url.protocol === "https:" ? url.href : null;
}

function homeAt(home: string | null, env: Env): string | null {
  if (!home || !URL.canParse(home)) return null;
  const url = new URL(home);
  if (url.protocol !== "https:") return null;
  return honouredNext(url.href, configOf(env));
}
