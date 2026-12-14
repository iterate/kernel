import { zoneOf } from "iterate/mind-config";
import { z } from "zod";
import { configOf, type Env } from "../env.ts";
import { textUpTo } from "../util.ts";

// Only local catalogue art can decorate a self-registered client. A device's
// name, label, code and registration URL never leave the issuer in a lookup.
const Model = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  target: z.string().regex(/^[a-z0-9][a-z0-9_]{0,63}$/),
  name: z.string().min(1).max(90),
  shortName: z.string().min(1).max(90).optional(),
  image: z.string().regex(/^\/device-images\/[a-z0-9_-]{1,90}\.(?:jpg|png|webp)$/),
});
const Catalog = z.object({ version: z.literal(1), devices: z.array(Model).max(256) });
type Model = z.infer<typeof Model>;
export type GadgetPhoto = { href: string; origin: string };
type Hint = { name: string; logoUri?: string; model?: string; device: boolean };

function originOf(env: Env) {
  const config = configOf(env);
  const zone = zoneOf(config, config.controlPlaneHostname);
  return zone && "https://gadgets." + zone;
}

export function localPhotoUri(env: Env, uri?: string) {
  const origin = originOf(env);
  if (!origin || !uri?.startsWith(origin + "/device-images/")) return;
  if (Model.shape.image.safeParse(uri.slice(origin.length)).success) return uri;
}

async function load(env: Env, origin: string): Promise<Model[]> {
  const key = "device-catalog:" + origin;
  const cached = await env.OAUTH_KV.get(key);
  if (cached) return Catalog.parse(JSON.parse(cached)).devices;
  const response = await fetch(origin + "/devices/catalog.json", {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(2000),
  });
  if (response.status !== 200) return [];
  const raw = await textUpTo(response, 128 * 1024);
  if (!raw) return [];
  const catalog = Catalog.parse(JSON.parse(raw));
  await env.OAUTH_KV.put(key, JSON.stringify(catalog), { expirationTtl: 3600 }).catch(() => {});
  return catalog.devices;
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
  const origin = originOf(env);
  let models: Promise<Model[]> | undefined;
  return async (hint: Hint): Promise<GadgetPhoto | undefined> => {
    if (!origin || (!hint.device && !hint.logoUri)) return;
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
