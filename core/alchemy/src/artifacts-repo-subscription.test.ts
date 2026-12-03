import assert from "node:assert/strict";
import { test } from "node:test";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import { subscriptionDropped } from "./artifacts-repo-subscription.ts";

// A DEPLOY THAT MOVES A MIND FROM `ConfigRepoEvents` TO `RepoEvents-config`: the new resource's
// create is refused (one subscription per repo), so it adopts the old resource's subscription
// and renames it. Alchemy then deletes the old row with the same subscription id. That delete
// must leave the subscription: on 3 Dec 2026 it deleted Jeeves's, and no push published the mind.

const accountId = "aaaaabbbbbccccc111112222233333aa";
const subscriptionId = "5162683d000000000000000000000000";

/** Runs the delete of a row named `oldName` against an account whose subscription
 *  `subscriptionId` has the name `liveName` (`undefined`: there is none). Answers the calls
 *  that it made, and each line it logged. */
async function dropped(oldName: string, liveName: string | undefined) {
  const calls: string[] = [];
  const lines: string[] = [];
  const cloudflare = HttpClient.make((request) => {
    calls.push(`${request.method} ${new URL(request.url).pathname}`);
    const body =
      liveName === undefined
        ? {
            success: false,
            errors: [{ code: 10404, message: "No subscription with this ID" }],
            messages: [],
            result: null,
          }
        : {
            success: true,
            errors: [],
            messages: [],
            result: {
              id: subscriptionId,
              created_at: "2026-11-01T00:00:00Z",
              modified_at: "2026-12-03T15:48:00Z",
              name: liveName,
              enabled: true,
              events: ["pushed", "token.created"],
              source: { type: "artifacts.repo", namespace: "repos", repo_name: "repos--config" },
              destination: { type: "queues.queue", queue_id: "queue-1" },
            },
          };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(body, { status: liveName === undefined ? 404 : 200 }),
      ),
    );
  });
  const logger = Logger.make(({ message }) => void lines.push(String(message)));
  const exit = await Effect.runPromiseExit(
    subscriptionDropped({ accountId, olds: { name: oldName }, output: { subscriptionId } }).pipe(
      Effect.provideService(HttpClient.HttpClient, cloudflare),
      Effect.provide(fromApiToken({ apiToken: Redacted.make("none") })),
      Effect.provide(Logger.layer([logger])),
    ),
  );
  return { ok: exit._tag === "Success", calls, lines };
}

const path = `/client/v4/accounts/${accountId}/event_subscriptions/subscriptions/${subscriptionId}`;

void test("a subscription that another resource adopted and renamed is not deleted", async () => {
  const { ok, calls, lines } = await dropped(
    "iterate-jeeves-events-config-repo",
    "iterate-jeeves-events-repo-config",
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, [`GET ${path}`]);
  assert.equal(lines.length, 1);
  assert.match(lines[0] || "", /now named iterate-jeeves-events-repo-config.*not deleted/);
});

void test("a subscription that still has the row's name is deleted", async () => {
  const { ok, calls, lines } = await dropped(
    "iterate-jeeves-events-repo-config",
    "iterate-jeeves-events-repo-config",
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, [`GET ${path}`, `DELETE ${path}`]);
  assert.deepEqual(lines, []);
});

void test("a subscription that is gone: the row leaves with no delete", async () => {
  const { ok, calls } = await dropped("iterate-jeeves-events-repo-config", undefined);
  assert.equal(ok, true);
  assert.deepEqual(calls, [`GET ${path}`]);
});
