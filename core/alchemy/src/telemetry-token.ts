// telemetry-token.ts — DELETION PROVIDERS FOR LEGACY TELEMETRY TOKENS.
//
// `TelemetryTokenProvider` lets Alchemy delete legacy `Iterate.TelemetryToken` state rows when
// upgrading older stacks (the stack no longer declares telemetry tables or tokens; its mind reads
// Cloudflare's own datasets and `metrics` through `itx.telemetry.query`).
//
// `AccountApiTokenDeleteFallbackProvider` wraps Alchemy's `AccountApiTokenProvider` so deleting
// an `AccountApiToken` resource succeeds even with a deploy sign-in that lacks API-token write
// permission: when Cloudflare refuses deletion for missing permission, it verifies the credential
// is valid, logs the token name and dashboard URL for manual removal, and lets Alchemy clear state.
// The one exception is `TelemetryAnalyticsToken` (`ANALYTICS_TOKEN`): a refusal fails the deploy.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import * as Retry from "@distilled.cloud/cloudflare/Retry";
import * as zones from "@distilled.cloud/cloudflare/zones";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as v from "valibot";

type TelemetryToken = Resource<
  "Iterate.TelemetryToken",
  {
    /** Descriptive name of the token (`iterate-<stage>-telemetry`). */
    name: string;
  },
  {
    /** The API token value, kept redacted in Alchemy's state. */
    value: Redacted.Redacted<string>;
  },
  never,
  Cloudflare.Providers
>;
const TelemetryToken = Resource<TelemetryToken>("Iterate.TelemetryToken");

/** Deletion-only provider for legacy `Iterate.TelemetryToken` state rows. */
export const TelemetryTokenProvider = () =>
  Provider.succeed(TelemetryToken, {
    // no program declares the resource: only a row of an earlier deploy can reach this provider
    reconcile: () =>
      Effect.die(
        "Iterate.TelemetryToken is retired: the stack has no telemetry tables, and its mind reads Cloudflare's own datasets and metrics through itx.telemetry.query.",
      ),
    // The token was created by the person in Cloudflare's dashboard, not by the deploy.
    delete: () => Effect.void,
  });

/** Attempts to delete a `Cloudflare.ApiToken.AccountApiToken`. When Cloudflare refuses for missing
 *  API-token write permission (and a read proves the credential is valid), logs the token name and
 *  dashboard URL so the owner can remove it manually and returns success. */
export const deleteLegacyAccountApiToken = <E, R, E2, R2>(
  remove: Effect.Effect<void, E, R>,
  credentialWorks: Effect.Effect<unknown, E2, R2>,
  token: { accountId: string; name: string; tokenId: string },
  say: (line: string) => void,
) =>
  remove.pipe(
    Effect.catchIf(refusedForPermissionShape, (refused) =>
      credentialWorks.pipe(
        Effect.flatMap(() =>
          Effect.sync(() =>
            say(
              `API token ${token.name} (${token.tokenId}) stays in Cloudflare: this deploy credential lacks permission to delete API tokens. Delete it in Cloudflare's dashboard: https://dash.cloudflare.com/${token.accountId}/api-tokens`,
            ),
          ),
        ),
        Effect.catchCause(() => Effect.fail(refused)),
      ),
    ),
  );

/** THE ANALYTICS TOKEN THAT A STACK MINTED UNTIL 22 NOV 2026: Account Analytics Read over the
 *  whole account, which nothing reads now. A refused delete of it fails the deploy: Alchemy keeps
 *  its state row (status `deleting`) and plans the delete again at the next deploy. Were it let go
 *  as the other tokens are, a token that reads the whole account would stay live with no trace in
 *  the stack's state. The deploy credential that minted it may delete it, so a refusal is not
 *  expected. Once a member deletes it in the dashboard, the next delete finds no token and
 *  succeeds. */
const ANALYTICS_TOKEN = "TelemetryAnalyticsToken";

/** Deletes the analytics token (`ANALYTICS_TOKEN`), or fails with a line that names it and says how
 *  to delete it. */
export const deleteAnalyticsToken = <E, R>(
  remove: Effect.Effect<void, E, R>,
  token: { accountId: string; name: string; tokenId: string },
  say: (line: string) => void,
) =>
  remove.pipe(
    Effect.tapError((refused) =>
      Effect.sync(() =>
        say(
          `API token ${token.name} (${token.tokenId}) reads the account's analytics and could not be deleted (${refusedForPermissionShape(refused) ? "this deploy credential lacks permission to delete API tokens" : wordsOf(refused)}). It stays in the stack's state, and this deploy fails. Delete it in Cloudflare's dashboard (https://dash.cloudflare.com/${token.accountId}/api-tokens), or deploy with a credential that may delete API tokens, then deploy again.`,
        ),
      ),
    ),
  );

/** Overrides Alchemy's `AccountApiTokenProvider` so deleting `AccountApiToken` resources succeeds
 *  even without `account_api_tokens` write scope, all but `ANALYTICS_TOKEN`. */
export const AccountApiTokenDeleteFallbackProvider = () =>
  Provider.effect(
    Cloudflare.ApiToken.AccountApiToken,
    Effect.gen(function* () {
      const base = yield* Cloudflare.ApiToken.AccountApiToken.Provider;
      const credentials = yield* Credentials;
      const httpClient = yield* HttpClient.HttpClient;
      const wrapped: Provider.ProviderService<Cloudflare.ApiToken.AccountApiToken> = {
        ...base,
        delete: (input) =>
          input.id === ANALYTICS_TOKEN
            ? deleteAnalyticsToken(
                base.delete(input).pipe(noRetryOnPermissionRefusal),
                input.output,
                console.log,
              )
            : deleteLegacyAccountApiToken(
                base.delete(input).pipe(noRetryOnPermissionRefusal),
                zones
                  .listZones({ account: { id: input.output.accountId }, perPage: 1 })
                  .pipe(
                    Effect.provideService(Credentials, credentials),
                    Effect.provideService(HttpClient.HttpClient, httpClient),
                  ),
                input.output,
                console.log,
              ),
      };
      return wrapped;
    }),
  ).pipe(Layer.provide(Cloudflare.ApiToken.AccountApiTokenProvider()));

/** WHETHER AN ERROR HAS THE SHAPE OF A REFUSAL FOR PERMISSION. Cloudflare answers 403 code 10000
 *  "Authentication error" (mapped to `Unauthorized` or `Forbidden`) or code 10001 "Method not
 *  allowed for token" (`Forbidden`) for a valid token lacking permission. */
const refusedForPermissionShape = (error: unknown) =>
  (Predicate.isTagged(error, "Unauthorized") && /^Authentication error$/i.test(wordsOf(error))) ||
  (Predicate.isTagged(error, "Forbidden") &&
    (/method not allowed for token/i.test(wordsOf(error)) ||
      /^Authentication error$/i.test(wordsOf(error))));

/** Retries transient Cloudflare errors (throttling, 5xx) with the SDK's default policy, but not a
 *  refusal for permission, so a deploy without API-token write fails fast instead of waiting
 *  about 24 s on retries. */
const noRetryOnPermissionRefusal = Retry.policy((lastError) => {
  const base = Retry.makeDefault(lastError);
  return {
    ...base,
    while: (error) => !refusedForPermissionShape(error) && (base.while?.(error) ?? true),
  };
});

const wordsOf = (refused: unknown) =>
  v.parse(v.fallback(v.optional(v.object({ message: v.string() })), undefined), refused)?.message ||
  "no reason given";
