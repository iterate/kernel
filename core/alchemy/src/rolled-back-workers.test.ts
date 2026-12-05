// A Worker that a way back by version left on an earlier version (rolled-back-workers.ts), against
// a pretend Alchemy provider and a pretend list of Cloudflare's deployments.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { Unowned } from "alchemy/AdoptPolicy";
import type { ProviderService } from "alchemy/Provider";
import * as Effect from "effect/Effect";
import {
  rolledBackLine,
  rolledBackTo,
  rolledBackWorkerProvider,
  type Serving,
} from "./rolled-back-workers.ts";

type WorkerService = ProviderService<Cloudflare.Worker>;
type Attributes = Cloudflare.Worker["Attributes"];

const recorded = "version-2";
const earlier = "version-1";
const output = {
  accountId: "account-1",
  workerName: "mind-mind",
  versionId: recorded,
} as Attributes;

void test("the recorded version serves: no way back", () => {
  assert.equal(rolledBackTo(output, [{ versionId: recorded, percentage: 100 }]), undefined);
  // a gradual rollout records the version it uploaded, which serves a part
  assert.equal(
    rolledBackTo(output, [
      { versionId: recorded, percentage: 10 },
      { versionId: earlier, percentage: 90 },
    ]),
    undefined,
  );
});

void test("the recorded version serves nothing: the version at 100% is the way back's", () => {
  assert.equal(rolledBackTo(output, [{ versionId: earlier, percentage: 100 }]), earlier);
  assert.equal(rolledBackTo(output, []), "none");
});

void test("a Worker with no deployment of its own is never taken as rolled back", () => {
  const serving: Serving = [{ versionId: earlier, percentage: 100 }];
  assert.equal(rolledBackTo({ ...output, versionId: undefined }, serving), undefined);
  assert.equal(rolledBackTo({ ...output, namespace: "user-workers" }, serving), undefined);
  assert.equal(rolledBackTo({ ...output, versionOf: "mind-mind" }, serving), undefined);
  assert.equal(rolledBackTo({ ...output, previewOf: "mind-mind" }, serving), undefined);
  assert.equal(rolledBackTo(undefined, serving), undefined);
});

void test("the plan: a rolled-back Worker that Alchemy finds unchanged is an update, said in one line", async () => {
  const run = provider({
    diff: { action: "noop" },
    serving: [{ versionId: earlier, percentage: 100 }],
  });
  const diff = await Effect.runPromise(run.provider.diff!(diffInput()));
  assert.equal(diff?.action, "update");
  assert.deepEqual(run.said, [rolledBackLine("mind-mind", recorded, earlier)]);
  // Alchemy's engine compares the props itself when the provider has no answer
  const none = provider({ diff: undefined, serving: [{ versionId: earlier, percentage: 100 }] });
  assert.equal((await Effect.runPromise(none.provider.diff!(diffInput())))?.action, "update");
});

void test("the plan: a Worker on its recorded version keeps Alchemy's answer, and a change asks nothing", async () => {
  const serves = provider({
    diff: { action: "noop" },
    serving: [{ versionId: recorded, percentage: 100 }],
  });
  assert.deepEqual(await Effect.runPromise(serves.provider.diff!(diffInput())), { action: "noop" });
  assert.deepEqual(serves.said, []);
  const changed = provider({ diff: { action: "update" }, serving: [] });
  assert.deepEqual(await Effect.runPromise(changed.provider.diff!(diffInput())), {
    action: "update",
  });
  assert.equal(changed.asked, 0);
});

void test("the drift: a rolled-back Worker reads as on the version that serves", async () => {
  const run = provider({ read: output, serving: [{ versionId: earlier, percentage: 100 }] });
  const read = (await Effect.runPromise(run.provider.read!(readInput()))) as Attributes;
  assert.equal(read.versionId, earlier);
  const gone = provider({ read: output, serving: [] });
  assert.equal(
    ((await Effect.runPromise(gone.provider.read!(readInput()))) as Attributes).versionId,
    undefined,
  );
  const serves = provider({ read: output, serving: [{ versionId: recorded, percentage: 100 }] });
  assert.equal(await Effect.runPromise(serves.provider.read!(readInput())), output);
});

void test("the drift: a Worker that Alchemy reads as someone else's stays so", async () => {
  const run = provider({
    read: Unowned(output),
    serving: [{ versionId: earlier, percentage: 100 }],
  });
  const read = await Effect.runPromise(run.provider.read!(readInput()));
  assert.equal(Unowned.is(read), true);
});

/** The wrapper over a pretend Alchemy provider whose diff answers `diff` and whose read answers
 *  `read`, with `serving` as Cloudflare's active deployment. */
function provider(options: { diff?: { action: string }; read?: Attributes; serving: Serving }) {
  const said: string[] = [];
  let asked = 0;
  // The cast: of the provider, only `diff` and `read` are called here.
  const base = {
    diff: () => Effect.succeed(options.diff),
    read: () => Effect.succeed(options.read),
  } as unknown as WorkerService;
  const wrapped = rolledBackWorkerProvider(
    base,
    () => Effect.sync(() => (asked++, options.serving)),
    (line) => void said.push(line),
  );
  return {
    provider: wrapped,
    said,
    get asked() {
      return asked;
    },
  };
}

// The casts: the wrapper reads only `output` of its input.
function diffInput() {
  return { id: "Mind", output } as unknown as Parameters<NonNullable<WorkerService["diff"]>>[0];
}
function readInput() {
  return { id: "Mind", output } as unknown as Parameters<NonNullable<WorkerService["read"]>>[0];
}
