import { textUpTo } from "./util.ts";
import { waitUntil } from "cloudflare:workers";
import { reportIssue } from "iterate/lib";
import { zoneOf } from "iterate/mind-config";
import * as v from "valibot";
import { configOf, type Env } from "./env.ts";
import { applicationOrigin } from "./application.ts";
import { honouredNext } from "./key-rules.ts";
import { text } from "./pages.ts";

const PROFILE_PATH = "/.well-known/iterate-profile";

const KEY = "iterate-mind-mark";
const PROFILE_MAX_BYTES = 20_000;

export type MindMark = { html: string; origin: string };

type Kept = { icon: string | null; home?: string | null; application?: string | null; checkedAt?: number; askAfter: number };

export async function mindMarkOf(env: Env): Promise<MindMark | null> {
  return shown(env).catch((error) => {
    reportIssue("mind-mark.failed", error);
    return null;
  });
}

export async function mindHomeOf(env: Env) {
  return (await launchOf(env)).home;
}

export async function launchOf(env: Env, applicationLink = false) {
  return keptProfile(env, applicationLink)
    .then(({ kept }) => ({
      home: homeAt(kept.home ?? null, env),
      application: applicationOrigin(kept.application, configOf(env)),
    }))
    .catch((error) => {
      reportIssue("mind-mark.failed", error);
      return { home: null, application: null };
    });
}

async function keptProfile(env: Env, applicationLink = false): Promise<{ kept: Kept; origin: string }> {
  const config = configOf(env);
  const origin = `https://${zoneOf(config, config.controlPlaneHostname) || config.zones[0]}`;
  let kept = await env.OAUTH_KV.get<Kept>(KEY, "json");
  // A newly published app can receive a deep link while the cached profile
  // still points elsewhere. Refresh a miss on demand and bound negative hits.
  if (!kept || (applicationLink && !kept.application && (kept.checkedAt ?? 0) + 30_000 <= Date.now()))
    kept = await read(env, origin, kept);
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
      if (answer.status === 404) return { icon: null, home: null, application: null };
      if (answer.status !== 200) return null;
      const profile = await textUpTo(answer, PROFILE_MAX_BYTES);
      if (!profile) return null;
      const said = v.safeParse(
        v.object({
          icon: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2048)))),
          application: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2048)))),
          home: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2048)))),
        }),
        JSON.parse(profile),
      );
      return said.success
        ? {
            icon: said.output.icon ? iconAt(said.output.icon, origin) : null,
            application: applicationOrigin(said.output.application, configOf(env)),
            home: said.output.home ? homeAt(said.output.home, env) : null,
          }
        : null;
    })
    .catch(() => null);
  const kept: Kept = heard
    ? { ...heard, checkedAt: Date.now(), askAfter: Date.now() + 5 * 60_000 }
    : { ...last, icon: last?.icon || null, checkedAt: Date.now(), askAfter: Date.now() + 60_000 };
  await env.OAUTH_KV.put(KEY, JSON.stringify(kept), { expirationTtl: 24 * 3600 }).catch((error) =>
    reportIssue("mind-mark.not-kept", error),
  );
  return kept;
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
