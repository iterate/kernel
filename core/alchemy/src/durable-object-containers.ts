// durable-object-containers.ts — A DRIFT THAT READS A DURABLE OBJECT'S CONTAINER AS IT IS. A
// Container with `schedulingPolicy: "durable_object"` (SandboxContainer and iterate-dev-image of
// ./stack.ts) owns no container application: Cloudflare gives one application to a Durable Object
// class, which Alchemy keeps as a row of its own (`Cloudflare.Containers.DurableObjectApplication`,
// read by its own provider). The Container's row holds a placeholder with the application id "".
// Alchemy's Container read (2.0.0-beta.87) has no branch for it: with no id it looks up an
// application under the Container's own generated name, finds none, and a drift called both
// Containers missing and would have run their reconcile again.
//
// Here the read of such a row answers the row as the state keeps it: the Container is the image
// that the Worker's upload names, and the application is checked through the class's row. Any
// other Container is read by Alchemy's provider.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

type ContainerService = Provider.ProviderService<Cloudflare.ContainerApplication>;
type Attributes = Cloudflare.ContainerApplication["Attributes"];

/** A row that Alchemy wrote for a Container of a Durable Object class: no application of its own. */
export const isDurableObjectRow = (output: Attributes | undefined) =>
  output?.schedulingPolicy === "durable_object" && output.applicationId === "";

/** Alchemy's Container provider `base`, whose `read` answers a Durable Object's Container row
 *  (`isDurableObjectRow`) as stored. */
export function durableObjectContainerProvider(base: ContainerService): ContainerService {
  if (!base.read) return base;
  const read = base.read;
  return {
    ...base,
    read: (input) =>
      isDurableObjectRow(input.output) ? Effect.succeed(input.output) : read(input),
  };
}

/** The stack's provider of Containers: put it over `Cloudflare.providers()`, which it overrides
 *  for this type. Alchemy's own registers a live and a local variant; a mind is never run by
 *  `alchemy dev`, so this one is the live variant alone. */
export const DurableObjectContainerProviders = () =>
  Provider.effect(
    Cloudflare.Container,
    // `Cloudflare.Container` has no `Provider` key at run time, as `Cloudflare.Worker` has: the
    // tag is the one of its type name
    Effect.map(
      Provider.Provider<Cloudflare.ContainerApplication>(Cloudflare.Container.Type),
      durableObjectContainerProvider,
    ),
  ).pipe(Layer.provide(Cloudflare.LiveContainerProvider()));
