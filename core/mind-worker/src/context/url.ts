import * as v from "valibot";
import { codedError } from "iterate/lib";
import { Hostname, isControlPlaneHostname, type MindConfig, zoneOf } from "iterate/mind-config";

export const URL_ROOT_DESCRIPTION =
  "a public URL of this mind's own code over HTTP, `https://<hostname><path>`: `url({ hostname?, path? })`, `hostname` a hostname of the mind's zones (the first zone when absent) and never its control-plane hostname: where that hostname is the first zone itself, name a `hostname`";

export function urlRoot(config: Pick<MindConfig, "controlPlaneHostname" | "zones">) {
  return async (target: { hostname?: string; path?: string } = {}) => {
    const { path = "/" } = target;
    if (!target.hostname && isControlPlaneHostname(config, config.zones[0]!))
      throw codedError(
        "INVALID_INPUT",
        `itx.url: name a hostname, as in url({ hostname: "app.${config.zones[0]}" }). With none, the URL is at the apex of the first zone, and ${config.controlPlaneHostname} is the mind's control plane, where the mind's own code answers nothing`,
      );
    const parsed = v.safeParse(Hostname, target.hostname || config.zones[0]);
    const hostname = parsed.success ? parsed.output : undefined;
    if (!hostname || !zoneOf(config, hostname) || isControlPlaneHostname(config, hostname))
      throw codedError(
        "INVALID_INPUT",
        `itx.url: ${JSON.stringify(target.hostname)} is not a hostname of this mind's own code (its zones are ${config.zones.join(", ")}; ${config.controlPlaneHostname} is the platform's)`,
      );
    if (!/^\/(?!\/)/.test(path))
      throw codedError(
        "INVALID_INPUT",
        `itx.url: the path ${JSON.stringify(path)} does not start with a single "/"`,
      );
    const url = new URL(path, `https://${hostname}`);
    if (url.origin !== `https://${hostname}`)
      throw codedError(
        "INVALID_INPUT",
        `itx.url: the path ${JSON.stringify(path)} leaves ${hostname}`,
      );
    return url.href;
  };
}
