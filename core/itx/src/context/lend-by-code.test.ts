// A lend with no row (`itx.rpcStubs.lend(key, stub)`), from a mind's own code: the lender's end
// (../iterate-context.ts), the SDK's scope that the code holds (iterate/sdk `itxScope`), and the
// context's directory, with a capnweb session as the connection that the code lends.
import { RpcTarget } from "capnweb";
import { expect, test, vi } from "vitest";
import type { IterateContextApi } from "iterate/api";
import { itxScope } from "../../../lib/src/sdk/itx-scope.ts";
import { defineItxHost } from "../host.ts";
import { IterateContextRpcTarget } from "../iterate-context.ts";
import { SessionTeardown } from "../session.ts";
import { capnwebLine, contextTakingLends } from "./lend-test-support.ts";
import { DurableObjectNameCodec } from "./paths.ts";

const attached = (rpcStubKey: string) => ({
  type: "events.iterate.com/itx/rpc-stub-attached",
  payload: { rpcStubKey },
});
const detached = (rpcStubKey: string) => ({
  type: "events.iterate.com/itx/rpc-stub-detached",
  payload: { rpcStubKey },
});

test("a stub that code lends is listed and called by its key, and its break says detached with no timer run", async () => {
  vi.useFakeTimers();
  const context = lendingContext();
  const line = capnwebLine();
  const peer = line.stubOf(new Peer());
  const itx = itxScope({ get: () => context.asLoadedCode() });

  await itx.rpcStubs.lend("meld:other.example.com", peer);
  expect(context.events).toEqual([attached("meld:other.example.com")]);
  expect(context.keys()).toEqual(["meld:other.example.com"]);
  expect(await context.call("meld:other.example.com", [["hostname"]])).toBe("other.example.com");

  line.drop();
  await context.said(2);
  expect(context.events).toEqual([
    attached("meld:other.example.com"),
    detached("meld:other.example.com"),
  ]);
  expect(context.keys()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a lend ends when its handle is released, and its handle says why", async () => {
  const context = lendingContext();
  const lend = await context.asLoadedCode().rpcStubs.lend("door", liveStub());
  lend[Symbol.dispose]();
  expect(await lend.lendEnded()).toBe("was recalled by its lender");
  await context.said(2);
  expect(context.events).toEqual([attached("door"), detached("door")]);
});

test.for(["itx.bridge", "itx", "subscription:sub-1", "", "k".repeat(257)])(
  "a lend with no row takes no key that a row's lend holds, and none that is no key: %s",
  async (rpcStubKey) => {
    const context = lendingContext();
    await expect(
      context.asLoadedCode().rpcStubs.lend(rpcStubKey, liveStub()),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(context.events).toEqual([]);
  },
);

test("a value that is no stub is refused before the context is asked", async () => {
  const context = lendingContext();
  await expect(
    context.asLoadedCode().rpcStubs.lend("door", { hostname: "other.example.com" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

// A rule may send a `cd` elsewhere (../iterate-context.ts `#appendBeforeLend`): the ticket then
// names the context that answered.
test("a ticket that another context answered lends nothing", async () => {
  const context = lendingContext("/elsewhere");
  await expect(
    context.asLoadedCode("/asked").rpcStubs.lend("door", liveStub()),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(context.events).toEqual([]);
});

defineItxHost({ firstPartyFacets: {} });

class Peer extends RpcTarget {
  hostname() {
    return "other.example.com";
  }
}

function liveStub() {
  return Object.assign(() => {}, { dup: () => liveStub() });
}

/** A context at `path` that takes lends, and its scope as its own loaded code gets it. */
function lendingContext(path = "/") {
  const context = contextTakingLends(path);
  vi.stubGlobal("WebSocketPair", context.WebSocketPair);
  return {
    ...context,
    asLoadedCode: (asked = path) =>
      new IterateContextRpcTarget(
        context.namespace,
        DurableObjectNameCodec.address(asked),
        new SessionTeardown(),
        (promise) => void promise,
        { principal: null, app: true },
        // the cast: the edge answers `rpcStubs` by its own `invoke` at run time
      ) as unknown as IterateContextApi,
  };
}
