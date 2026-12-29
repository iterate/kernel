// deploy.ts — LOOKUP OF A DEPLOYED MIND IN CLOUDFLARE, used by `iterate recover` and
// `iterate installer`, plus the stage-name helper (`stageNameOf`).
//
// Installing a mind is documented in ../../../INSTALL.md.
import * as v from "valibot";
import { jsonOf } from "iterate/mind-identity-log";
import { MindConfig, zoneCoversControlPlaneHostname } from "iterate/mind-config";
import { type Cloudflare, parsed } from "./cloudflare-access.ts";

/** THE STAGE NAME OF A MIND'S FIRST ZONE (core/alchemy/src/config.ts `stageName`). */
export function stageNameOf(zone: string) {
  const name = zone.replaceAll(".", "-");
  return (/^[a-z]/.test(name) ? name : `z${name}`).slice(0, 32).replace(/-+$/, "");
}

/** A deployed mind's config as its Workers hold it. `mindId` may be absent: the Workers of a
 *  mind that was deployed before a mind had an id hold none. Every other rule of `MindConfig`
 *  holds, the control-plane hostname under one of the zones among them: `iterate recover`
 *  prints a sign-in link at that hostname, so a config that names a hostname outside the mind
 *  is no config of a mind. */
const DeployedConfig = v.pipe(
  v.object({ ...MindConfig.entries, mindId: v.optional(MindConfig.entries.mindId) }),
  v.check((config) => zoneCoversControlPlaneHostname(config)),
);

/** THE WHOLE CONFIG OF THE DEPLOY THAT A MIND RUNS, as the stack keeps it in its boundary
 *  Worker's plain-text variable `DEPLOY_CONFIG` (core/alchemy/src/config.ts `MindConfig`). */
const KeptDeployConfig = v.looseObject({
  alchemy: v.looseObject({ stageName: v.string() }),
  cloudflare: v.looseObject({ accountId: v.string(), zones: v.array(v.string()) }),
});

/** A mind that is deployed: its stage, its own config, and its deploy's whole config, which a
 *  mind deployed before the stack kept it lacks. */
export type DeployedMind = v.InferOutput<typeof DeployedConfig> & {
  stageName: string;
  deployConfig?: v.InferOutput<typeof KeptDeployConfig>;
};

/** What Cloudflare answers for a Worker's settings: its bindings, a plain-text one with its text. */
const WorkerSettings = v.object({
  bindings: v.array(v.object({ type: v.string(), name: v.string(), text: v.optional(v.string()) })),
});

/** A DEPLOYED MIND'S CONFIG OUT OF ITS BOUNDARY WORKER'S SETTINGS: the stack gives every Worker
 *  the same config as the plain-text variable `ITERATE` (iterate/mind-config), and Cloudflare
 *  lists a Worker's plain-text variables with their text. Undefined for settings that hold none. */
export function mindConfigIn(settings: unknown): Omit<DeployedMind, "stageName"> | undefined {
  const text = (name: string) =>
    v
      .parse(v.fallback(v.optional(WorkerSettings), undefined), settings)
      ?.bindings.find((binding) => binding.type === "plain_text" && binding.name === name)?.text;
  const result = v.safeParse(DeployedConfig, jsonOf(text("ITERATE") || ""));
  const config = result.success ? result.output : undefined;
  const deployConfig = parsed(KeptDeployConfig, text("DEPLOY_CONFIG") || "");
  return config && { ...config, deployConfig };
}

/** THE MIND THAT IS DEPLOYED AS THE STAGE `stageName` OF THE ACCOUNT, with its own config, or
 *  undefined when the account has no such mind. The config is read from the boundary Worker's
 *  settings (`mindConfigIn`). */
export async function deployedMind(
  cf: Cloudflare,
  account: string,
  stageName: string,
): Promise<DeployedMind | undefined> {
  const boundary = `iterate-${stageName}-boundary`;
  const settings = await cf("GET", `/accounts/${account}/workers/scripts/${boundary}/settings`);
  if (settings.status === 404) return undefined;
  if (
    settings.status === 200 &&
    !v
      .parse(v.fallback(v.optional(WorkerSettings), undefined), settings.result)
      ?.bindings.some((binding) => binding.name === "ITERATE")
  )
    throw new Error(
      `The mind whose boundary Worker is ${boundary} runs iterate's earlier stack, and this command works on a mind of the new stack alone. Nothing was changed.`,
    );
  const config = mindConfigIn(settings.result);
  if (!config)
    throw new Error(
      `Cloudflare did not answer with the config of the mind whose boundary Worker is ${boundary} (${settings.status}: ${settings.error || "settings with no variable ITERATE"}). Nothing was changed.`,
    );
  return { ...config, stageName };
}
