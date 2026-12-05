// stack-providers.ts — the providers of the stack's resources (../alchemy.run.ts): Alchemy's own
// for Cloudflare, under the stack's own ones, which win for their types.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Layer from "effect/Layer";
import { AccessTeamProvider } from "./access-team.ts";
import { ArtifactsNamespaceProvider } from "./artifacts-namespace.ts";
import { ArtifactsRepoSubscriptionProvider } from "./artifacts-repo-subscription.ts";
import { CatalogTablesOfSinksProvider } from "./catalog-tables-of-sinks.ts";
import { MindMadeTelemetryTablesProvider } from "./mind-made-telemetry-tables.ts";
import { ContainerSnapshotProviders } from "./container-snapshots.ts";
import { DurableObjectContainerProviders } from "./durable-object-containers.ts";
import { CallsWithoutWriteProviders } from "./realtime.ts";
import { RetiredCloudflareOAuthClientProvider } from "./retired-cloudflare-oauth-client.ts";
import { RolledBackWorkerProviders } from "./rolled-back-workers.ts";
import {
  AccountApiTokenDeleteFallbackProvider,
  TelemetryTokenProvider,
} from "./telemetry-token.ts";

export const stackProviders = () =>
  Layer.mergeAll(
    AccessTeamProvider(),
    ArtifactsNamespaceProvider(),
    ArtifactsRepoSubscriptionProvider(),
    CatalogTablesOfSinksProvider(),
    // the telemetry tables that a mind made itself: a destroy removes them
    // (src/mind-made-telemetry-tables.ts)
    MindMadeTelemetryTablesProvider(),
    // the stack's former OAuth client: its row leaves the state with no call
    // (src/retired-cloudflare-oauth-client.ts)
    RetiredCloudflareOAuthClientProvider(),
    // the telemetry token that a stack keeps in state from an earlier deploy
    TelemetryTokenProvider(),
    // legacy AccountApiToken cleanup succeeds even without API-token write scope on fresh sign-ins
    AccountApiTokenDeleteFallbackProvider(),
    // Alchemy's own providers of the SFU app and TURN key, where a credential without "Calls
    // Write" leaves them not made (src/realtime.ts): these win over `Cloudflare.providers()`
    CallsWithoutWriteProviders(),
    // Alchemy's own provider of the sandbox's container application, where a destroy deletes it
    // although the registry refuses its saved snapshots, and names them (src/container-snapshots.ts)
    ContainerSnapshotProviders(),
    // Alchemy's own provider of Workers, where a Worker that a way back by version left on an
    // earlier version is planned as an update (src/rolled-back-workers.ts)
    RolledBackWorkerProviders(),
    // Alchemy's own provider of Containers, where a drift reads a Durable Object's Container as
    // the state keeps it (src/durable-object-containers.ts)
    DurableObjectContainerProviders(),
  ).pipe(Layer.provideMerge(Cloudflare.providers()));
