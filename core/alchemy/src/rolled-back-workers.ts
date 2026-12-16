// rolled-back-workers.ts — A WORKER ROLLED BACK BY VERSION IS PLANNED AS AN UPDATE. The way back of
// a deploy puts each Worker's earlier version back at 100% at Cloudflare, by the deployments API
// (`wrangler rollback`, rollback.mjs on beelink), and leaves the stack's state as it was: it still
// records the newer version (`versionId`) and that version's hashes. Alchemy's plan compares the
// props with the state alone, so it planned such a Worker as a noop, and an apply left it on the
// old code; its drift kept the recorded version, which still exists, and saw nothing either.
//
// Here the plan and the deploy ask Cloudflare which versions serve each Worker. When the recorded
// version serves no traffic, the Worker is an update (one line says so), and the apply uploads it
// again. A drift reads the version that serves at 100% in its place, so it reports the Worker as
// drifted. A Worker of a dispatch namespace, a version Worker and a preview have no such
// deployment, and stay as Alchemy plans them.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Workers from "@distilled.cloud/cloudflare/workers";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import type { ProviderError } from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { checkGadgetStorage } from "./config.ts";
import { eachLineOnce } from "./realtime.ts";

type WorkerService = Provider.ProviderService<Cloudflare.Worker>;
type Attributes = Cloudflare.Worker["Attributes"];

/** The versions of the Worker's active deployment with their percentages; none when it has none. */
export type Serving = ReadonlyArray<{ versionId: string; percentage: number }>;

/** The version that a way back left the Worker on, when the state's recorded version serves no
 *  traffic; `undefined` when it serves, or when Alchemy records no deployment of it. */
export const rolledBackTo = (
  output: Pick<Attributes, "versionId" | "namespace" | "versionOf" | "previewOf"> | undefined,
  serving: Serving,
) => {
  if (!output?.versionId || output.namespace || output.versionOf || output.previewOf)
    return undefined;
  if (serving.some((version) => version.versionId === output.versionId)) return undefined;
  return serving.find((version) => version.percentage === 100)?.versionId ?? "none";
};

export const rolledBackLine = (workerName: string, recorded: string, serving: string) =>
  `${workerName} serves version ${serving} at Cloudflare, and the stack's state records ${recorded}: a way back by version, so the Worker is planned as an update, which uploads it again.`;

/** Alchemy's Worker provider `base`, whose `diff` plans an update for a rolled-back Worker
 *  (`rolledBackTo`) that it would leave as it is, and whose `read` gives the serving version as
 *  `versionId`. */
export function rolledBackWorkerProvider(
  base: WorkerService,
  serving: (output: Attributes) => Effect.Effect<Serving, ProviderError>,
  say: (line: string) => void,
): WorkerService {
  const servingOf = (output: Attributes | undefined) =>
    output?.versionId && !output.namespace && !output.versionOf && !output.previewOf
      ? serving(output)
      : Effect.succeed([] as Serving);
  const service = base;
  return {
    ...service,
    ...(service.diff && {
      diff: (input) =>
        Effect.gen(function* () {
          checkGadgetStorage(
            input.id,
            input.olds?.env,
            "env" in input.news ? input.news.env : undefined,
          );
          const diff = yield* service.diff!(input);
          if ((diff && diff.action !== "noop") || !input.output) return diff;
          const to = rolledBackTo(input.output, yield* servingOf(input.output));
          if (to === undefined) return diff;
          say(rolledBackLine(input.output.workerName, input.output.versionId!, to));
          // the props are unchanged, so nothing that Alchemy names "stable" in an update moves
          return {
            action: "update" as const,
            stables: ["workerId", "workerName", "url", "durableObjectNamespaces"],
          };
        }),
    }),
    ...(service.read && {
      read: (input) =>
        Effect.gen(function* () {
          const attributes = yield* service.read!(input);
          if (!attributes) return attributes;
          const to = rolledBackTo(attributes, yield* servingOf(attributes));
          if (to === undefined) return attributes;
          const observed = {
            ...attributes,
            versionId: to === "none" ? undefined : to,
          };
          return Unowned.is(attributes) ? Unowned(observed) : observed;
        }),
    }),
  };
}

/** The stack's provider of Workers: put it over `Cloudflare.providers()`, which it overrides for
 *  this type. Alchemy's own registers a live and a local variant; a mind is never run by
 *  `alchemy dev`, so this one is the live variant alone. */
export const RolledBackWorkerProviders = () =>
  Provider.effect(
    Cloudflare.Worker,
    Effect.gen(function* () {
      // the deploy's Cloudflare credentials and HTTP client, which Alchemy's own calls use
      const context = yield* Effect.context<Workers.CloudflareOpContext>();
      return rolledBackWorkerProvider(
        yield* Cloudflare.Worker.Provider,
        (output) =>
          Workers.listScriptDeployments({
            accountId: output.accountId,
            scriptName: output.workerName,
          }).pipe(
            Effect.map(({ deployments }) => deployments[0]?.versions ?? []),
            Effect.catchTag("WorkerNotFound", () => Effect.succeed([] as Serving)),
            Effect.provideContext(context),
          ),
        eachLineOnce(console.log),
      );
    }),
  ).pipe(Layer.provide(Cloudflare.LiveWorkerProvider()));
