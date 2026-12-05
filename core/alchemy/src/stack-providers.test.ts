// The stack's providers (stack-providers.ts), built as Alchemy's CLI builds them for a plan, with
// the real `Cloudflare.providers()` under them and a state in memory: no Cloudflare call is made.
// A provider layer that cannot be built fails every plan of the stack (kernel #226 did).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Alchemy from "alchemy";
import { buildProviders, PLACEHOLDER_STAGE } from "alchemy/Alchemist/Operations";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Interaction from "alchemy/Interaction";
import { findProviderByType } from "alchemy/Provider";
import { inMemoryState } from "alchemy/State/InMemoryState";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { stackProviders } from "./stack-providers.ts";

const cliServices = Layer.mergeAll(
  Layer.succeed(ArtifactStore, createArtifactStore()),
  Layer.succeed(Alchemy.Stage, PLACEHOLDER_STAGE),
  Interaction.layerNonInteractive(),
).pipe(
  Layer.provideMerge(Layer.mergeAll(AlchemyContextLive, ProfileStoreLive, CredentialsStoreLive)),
  Layer.provideMerge(
    Layer.mergeAll(
      PlatformServices,
      FetchHttpClient.layer,
      ConfigProvider.layer(ConfigProvider.fromUnknown({})),
    ),
  ),
);

void test("the stack's providers build, and the stack's own win for Workers and Containers", async () => {
  const stack = Alchemy.Stack(
    "probe",
    { providers: stackProviders(), state: inMemoryState() },
    Effect.void,
  );
  const found = await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* buildProviders(stack);
      return yield* Effect.provide(
        Effect.all({
          worker: findProviderByType("Cloudflare.Worker", "live"),
          container: findProviderByType("Cloudflare.Container", "live"),
        }),
        context,
      );
    }).pipe(Effect.scoped, Effect.provide(cliServices)),
  );
  // Alchemy's own are registered for two modes; the stack's own are the live variant alone
  assert.equal(found.worker.modes, undefined);
  assert.equal(found.container.modes, undefined);
  // a Durable Object's Container row reads as stored, with no call to Cloudflare
  const row = { accountId: "account-1", applicationId: "", schedulingPolicy: "durable_object" };
  const read = await Effect.runPromise(
    found.container.read!({
      id: "SandboxContainer",
      output: row,
    } as never) as Effect.Effect<unknown>,
  );
  assert.equal(read, row);
});
