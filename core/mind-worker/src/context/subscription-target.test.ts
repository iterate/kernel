import { Miniflare } from "miniflare";
import { expect, test } from "vitest";
import { worker } from "./fixtures/worker.ts";

const source = `
import { env, RpcTarget } from "cloudflare:workers";
import { defineItxHost, IterateContextDurableObject, sessionContext } from "./itx/src/index.ts";
export { ItxEntrypoint } from "./itx/src/index.ts";

const mailbox = () => env.CONTEXTS.getByName("/mailbox");
defineItxHost({ firstPartyFacets: {}, roots: {
  courier: {
    description: "test delivery",
    ofItsContext: true,
    build: ({ path }) => ({
      to: peer => mailbox().receiver(path, peer),
    }),
  },
} });

export class Room extends IterateContextDurableObject {
  receipts = [];
  both = Promise.withResolvers();
  receiver(path, mode) {
    const receipt = [path];
    this.receipts.push(receipt);
    const index = this.receipts.length;
    const both = this.both;
    return new class extends RpcTarget {
      async deliver(batch) {
        const first = Array.isArray(batch) ? batch[0] : batch;
        receipt.push(first.payload.stage);
        if (mode === "retry" && index === 1) {
          receipt.push("failed");
          throw new Error("retry this delivery");
        }
        if (mode === "parallel") {
          if (index === 2) both.resolve();
          await both.promise;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
        receipt.push("done");
      }
      [Symbol.dispose]() { receipt.push("closed"); }
    }();
  }
  history() { return this.receipts; }
}

export default {
  async fetch(req, env, ctx) {
    using session = sessionContext(ctx, { principal: { actor: "owner" } });
    const room = session.cd("/board");
    const mode = new URL(req.url).pathname.slice(1);
    await room.append({
      type: "events.iterate.com/itx/subscription-configured",
      payload: { name: "outbox", consumes: ["test/message"], ordered: mode !== "parallel",
        target: ["itx", ["cd", "/"], "courier", ["to", mode], "deliver"] },
    });
    const message = stage => ({ type: "test/message", payload: { stage } });
    const waitFor = async count => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const history = await mailbox().history();
        if (history.filter(r => r.includes("closed")).length >= count || Date.now() >= deadline)
          return history;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    if (mode === "parallel") await room.append(message("first"), message("second"));
    else {
      await room.append(message("first"));
      if (mode === "ordered") {
        await waitFor(1);
        await room.append(message("second"));
      }
    }
    return Response.json(await waitFor(2));
  }
};`;

// A subscription can resolve a receiver on the root before invoking its final method.
// The receiver arrives in the sending room as a native Workers RPC stub.
test.concurrent.each(["ordered", "parallel", "retry"])(
  "a subscription releases each remote receiver once its own delivery settles (%s)",
  async (mode) => {
    const mind = await worker("mind", source, {
      env: {
        CF_VERSION_METADATA: { type: "version-metadata" },
        CONTEXTS: { type: "durable-object", worker: "mind", exportName: "Room" },
      },
      exports: {
        Room: { type: "durable-object", storage: "sqlite" },
        ItxEntrypoint: { type: "worker" },
      },
    });
    const runtime = new Miniflare({ workers: [mind] });
    try {
      const response = await runtime.dispatchFetch("http://mind.example/" + mode);
      if (!response.ok) throw new Error(await response.text());
      const records = (await response.json()) as string[][];
      if (mode === "parallel") records.sort((a, b) => a[1]!.localeCompare(b[1]!));
      expect(records).toEqual(mode === "retry" ? [
        ["/", "first", "failed", "closed"],
        ["/", "first", "done", "closed"],
      ] : [
        ["/", "first", "done", "closed"],
        ["/", "second", "done", "closed"],
      ]);
    } finally {
      await runtime.dispose();
    }
  },
  30_000,
);
