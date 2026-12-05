// A drift's read of a Durable Object's Container (durable-object-containers.ts), against a pretend
// Alchemy provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { ProviderService } from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { durableObjectContainerProvider, isDurableObjectRow } from "./durable-object-containers.ts";

type ContainerService = ProviderService<Cloudflare.ContainerApplication>;
type Attributes = Cloudflare.ContainerApplication["Attributes"];

// The casts: only these fields are read.
const placeholder = {
  accountId: "account-1",
  applicationId: "",
  applicationName: "mind-sandboxcontainer",
  schedulingPolicy: "durable_object",
  image: "registry.example/account-1/sandbox:tag-1",
} as unknown as Attributes;
const ownApplication = {
  ...placeholder,
  applicationId: "app-1",
  schedulingPolicy: "default",
} as unknown as Attributes;

void test("only a durable_object row with no application of its own is a Durable Object's", () => {
  assert.equal(isDurableObjectRow(placeholder), true);
  assert.equal(isDurableObjectRow(ownApplication), false);
  assert.equal(isDurableObjectRow({ ...placeholder, applicationId: "app-1" }), false);
  assert.equal(isDurableObjectRow(undefined), false);
});

void test("a Durable Object's Container reads as the state keeps it, and Alchemy's lookup is not asked", async () => {
  const run = provider();
  assert.equal(await Effect.runPromise(run.provider.read!(readInput(placeholder))), placeholder);
  assert.equal(run.asked, 0);
});

void test("any other Container is read by Alchemy's provider", async () => {
  const run = provider();
  assert.equal(await Effect.runPromise(run.provider.read!(readInput(ownApplication))), undefined);
  assert.equal(await Effect.runPromise(run.provider.read!(readInput(undefined))), undefined);
  assert.equal(run.asked, 2);
});

/** The wrapper over a pretend Alchemy provider whose read finds nothing, as Alchemy's does for a
 *  Durable Object's Container. */
function provider() {
  let asked = 0;
  // The cast: of the provider, only `read` is called here.
  const base = {
    read: () => Effect.sync(() => (asked++, undefined)),
  } as unknown as ContainerService;
  const wrapped = durableObjectContainerProvider(base);
  return {
    provider: wrapped,
    get asked() {
      return asked;
    },
  };
}

// The cast: the wrapper reads only `output` of its input.
function readInput(output: Attributes | undefined) {
  return { id: "SandboxContainer", output } as unknown as Parameters<
    NonNullable<ContainerService["read"]>
  >[0];
}
