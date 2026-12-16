import { zoneOf } from "iterate/mind-config";
import * as v from "valibot";
import { configOf, type Env } from "../env.ts";
import { textUpTo } from "../util.ts";

// Only local catalogue art can decorate a self-registered client. A gadget's
// name, label, code and registration URL never leave the issuer in a lookup.
const Model = v.object({
  id: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,79}$/)),
  target: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9_]{0,63}$/)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(90)),
  shortName: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(90))),
  image: v.pipe(v.string(), v.regex(/^\/gadget-images\/[a-z0-9_-]{1,90}\.(?:jpg|png|webp)$/)),
});
const Catalog = v.object({ version: v.literal(1), gadgets: v.pipe(v.array(Model), v.maxLength(256)) });
type Model = v.InferOutput<typeof Model>;
export type GadgetPhoto = { href: string; origin: string };
type Hint = { name: string; logoUri?: string; model?: string; gadget: boolean };

export function gadgetOrigin(env: Env) {
  const config = configOf(env);
  const zone = zoneOf(config, config.controlPlaneHostname);
  return zone && "https://gadgets." + zone;
}

export function localPhotoUri(env: Env, uri?: string) {
  const origin = gadgetOrigin(env);
  if (!origin || !uri?.startsWith(origin + "/gadget-images/")) return;
  if (v.safeParse(Model.entries.image, uri.slice(origin.length)).success) return uri;
}

async function load(env: Env, origin: string): Promise<Model[]> {
  const key = "gadget-catalog:v2:" + origin;
  const cached = await env.OAUTH_KV.get(key);
  if (cached) return v.parse(Catalog, JSON.parse(cached)).gadgets;
  const response = await fetch(origin + "/gadgets/catalog.json", {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(2000),
  });
  if (response.status !== 200) return [];
  const raw = await textUpTo(response, 128 * 1024);
  if (!raw) return [];
  const catalog = v.parse(Catalog, JSON.parse(raw));
  await env.OAUTH_KV.put(key, JSON.stringify(catalog), { expirationTtl: 3600 }).catch(() => {});
  return catalog.gadgets;
}

// Older setups sent a catalogue name or radio name, sometimes preceded by
// a room and followed by the four or six hexadecimal digits on the board.
// Ambiguous names get initials. Never use a name to confer domain ownership.
function matchesLabel(model: Model, name: string) {
  const label = name
    .trim()
    .toLowerCase()
    .replace(/^iterate\s+/, "");
  const stem = label.replace(/[\s_-]+[a-f0-9]{4}(?:[a-f0-9]{2})?$/, "");
  return [model.target, model.id, model.name, model.shortName].some((part) => {
    if (!part) return false;
    const word = part.toLowerCase();
    return label === word || (stem !== label && (stem === word || stem.endsWith(" " + word)));
  });
}

// A per-page reader shares a single bounded lookup across the entire access list.
export function gadgetPhotos(env: Env) {
  const origin = gadgetOrigin(env);
  let models: Promise<Model[]> | undefined;
  return async (hint: Hint): Promise<GadgetPhoto | undefined> => {
    if (!origin || (!hint.gadget && !hint.logoUri)) return;
    if (hint.logoUri && !localPhotoUri(env, hint.logoUri)) return;
    models ??= load(env, origin).catch(() => []);
    const matching = (await models).filter((row) => {
      if (hint.model) return row.target === hint.model;
      if (hint.logoUri) return origin + row.image === hint.logoUri;
      return matchesLabel(row, hint.name);
    });
    if (matching.length !== 1) return;
    return { origin, href: origin + matching[0]!.image };
  };
}
