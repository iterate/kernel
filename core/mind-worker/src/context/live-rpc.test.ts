import { build } from "esbuild";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { Miniflare } from "miniflare";
import { expect, test } from "vitest";

// A real Workers RPC hop gives the client a native stub, even for a bare function.
// Testing just the local objects misses the session disposer on a wrapped answer.
const worker = `
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { newWebSocketRpcSession, RpcStub } from "capnweb";
import { itxScope } from "../lib/src/sdk/itx-scope.ts";
import { walkUnderCause } from "../lib/src/sdk/call-with-cause.ts";
import { InvokeHandle } from "iterate/expression";
import { itxAnswerDetachedFromSession, rpcSuccess, walkSteps } from "../itx/src/context/dispatch.ts";
import { untilBodyEnds } from "../itx/src/context/answer-body.ts";
import { DurableObjectNameCodec } from "../itx/src/context/paths.ts";
import { IterateContextRpcTarget } from "../itx/src/iterate-context.ts";
import { SessionTeardown } from "../itx/src/session.ts";

class Counter extends RpcTarget {
  #n = 0;
  increment() { return ++this.#n; }
}

class Editor extends RpcTarget {
  #sink;
  #closed;
  constructor(sink, closed) { super(); this.#sink = sink.dup(); this.#closed = closed; }
  async draw(text) {
    using layer = await this.#sink.createLayer();
    return await layer.paint(text);
  }
  [Symbol.dispose]() { this.#sink[Symbol.dispose](); this.#closed(); }
}

export class Room extends DurableObject {
  // A factory (e.g. repos.get) can pass a native stub through this room.
  // Its caller still owns a live handle when the outer answer is released.
  #released = 0;
  tracked() {
    const release = () => this.#released++;
    return new class extends Counter {
      [Symbol.dispose]() { release(); }
    }();
  }
  async fromProducer() { return await this.env.ROOM.getByName("producer").tracked(); }
  async released() { return await this.env.ROOM.getByName("producer").releaseCount(); }
  releaseCount() { return this.#released; }
  #ended = 0;
  response() {
    const response = new Response("live answer", { headers: { "content-type": "text/event-stream" } });
    Object.defineProperty(response, Symbol.dispose, { value: () => this.#ended++ });
    return response;
  }
  bodyEnds() { return this.#ended; }
  #cancelled = 0;
  late(raw) {
    let left = 100;
    const stream = new ReadableStream({
      async pull(out) {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (left-- > 0) out.enqueue(new Uint8Array(1024));
        else out.close();
      },
      cancel: () => { this.#cancelled++; },
    });
    return raw ? stream : new Response(stream);
  }
  cancelled() { return this.#cancelled; }
  #headers = Promise.withResolvers();
  #asked = 0;
  async afterClose(raw) {
    this.#asked++;
    await this.#headers.promise;
    return this.late(raw);
  }
  asked() { return this.#asked; }
  sendHeaders() { this.#headers.resolve(); }
  #opened = 0;
  open() { this.#opened++; return new Counter(); }
  wrapped() { return { counter: this.open() }; }
  fn() {
    let count = 0;
    return () => ++count;
  }
  relay() { return new RpcStub(new Counter()); }
  async forwarded(wrap) {
    using itx = itxScope({ get: () => this.env.ROOM.getByName("producer") });
    const counter = await itx.open();
    return wrap ? { counter: counter.dup() } : counter.dup();
  }
  dynamic() {
    let count = 0;
    return new InvokeHandle(() => ++count, { takesTheRest: true });
  }
  loaded(name) { return walkUnderCause(this, undefined, [[name]]); }
  opened() { return this.#opened; }
  #closed = 0;
  closed() { return this.#closed; }
  edit({ sink }) { return new Editor(sink, () => this.#closed++); }

  // Only stand in for the room's routing.
  async invokeSafe(expression, args) {
    const { value } = await walkSteps({ value: this, receiver: undefined }, expression.slice(1));
    return rpcSuccess(untilBodyEnds(itxAnswerDetachedFromSession(value, expression, args), () => {}));
  }
}

class Sink extends RpcTarget {
  #name;
  constructor(name) { super(); this.#name = name; }
  createLayer() {
    const name = this.#name;
    return new class extends RpcTarget {
      paint(text) { return name + ":" + text; }
    }();
  }
}

export default {
  async fetch(req, env, ctx) {
    // Returning from this Worker destroys its execution context before the room answers.
    // There is no reader left on that side to clean up either RPC.
    if (new URL(req.url).pathname === "/leave") {
      const room = env.ROOM.getByName("abandoned");
      for (const raw of [true, false])
        void room.invokeSafe(["itx", ["afterClose", raw]], []).catch(() => {});
      return Response.json(await room.asked());
    }
    if (new URL(req.url).pathname === "/finish") {
      const room = env.ROOM.getByName("abandoned");
      await room.sendHeaders();
      for (let i = 0; i < 50 && await room.cancelled() < 2; ++i)
        await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json(await room.cancelled());
    }
    const target = new IterateContextRpcTarget(
      env.ROOM, DurableObjectNameCodec.address("/"), new SessionTeardown(),
      p => ctx.waitUntil(p), { principal: null }, undefined, true,
    );
    const [client, server] = Object.values(new WebSocketPair());
    client.accept();
    server.accept();
    try {
      using peer = newWebSocketRpcSession(server, target);
      using api = newWebSocketRpcSession(client);
      const call = (method, ...args) => api.invoke(["itx", [method, ...args]]);
      const tracked = await call("fromProducer");
      const first = await tracked.increment();
      const whileHeld = await call("released");
      const second = await tracked.increment();
      tracked[Symbol.dispose]();
      // Let the release cross both RPC hops. Keep the same client connected.
      let afterRelease = await call("released");
      for (let i = 0; i < 20 && !afterRelease; ++i) {
        await new Promise(resolve => setTimeout(resolve, 5));
        afterRelease = await call("released");
      }
      const live = { first, second, whileHeld, afterRelease };
      const body = await (await call("response")).text();
      let bodyEnds = await call("bodyEnds");
      for (let i = 0; i < 20 && !bodyEnds; ++i) {
        await new Promise(resolve => setTimeout(resolve, 5));
        bodyEnds = await call("bodyEnds");
      }
      const teardown = new SessionTeardown();
      const viewer = new IterateContextRpcTarget(
        env.ROOM, DurableObjectNameCodec.address("/"), teardown,
        p => ctx.waitUntil(p), { principal: null },
      );
      const late = [true, false].map(raw => viewer.invoke(["itx", ["late", raw]]));
      teardown.disposeAll();
      await Promise.all(late);
      let cancelled = await call("cancelled");
      for (let i = 0; i < 50 && cancelled < 2; ++i) {
        await new Promise(resolve => setTimeout(resolve, 10));
        cancelled = await call("cancelled");
      }
      using bare = await call("open");
      using wrapped = await call("wrapped");
      const twice = async counter => [await counter.increment(), await counter.increment()];
      using fn = await call("fn");
      using relay = await call("loaded", "relay");
      using forwarded = await call("forwarded", false);
      using nested = await call("forwarded", true);
      using dynamic = await call("loaded", "dynamic");
      const counts = {
        bare: await twice(bare),
        wrapped: await twice(wrapped.counter),
        fn: [await fn(), await fn()],
        relay: await twice(relay),
        forwarded: await twice(forwarded),
        nested: await twice(nested.counter),
        dynamic: await twice(dynamic),
      };

      // Both edit calls have returned before the first callback crosses back.
      const left = await call("edit", { sink: new Sink("left") });
      using right = await call("edit", { sink: new Sink("right") });
      const marks = [await left.draw("one"), await right.draw("two")];
      left[Symbol.dispose]();
      let rejected = false;
      try { await left.draw("stale"); } catch { rejected = true; }
      marks.push(await right.draw("three"));
      return Response.json({ live, body, bodyEnds, cancelled, counts, opened: await call("opened"), marks, rejected, closed: await call("closed") });
    } finally {
      client.close();
    }
  },
};`;

test("a live answer keeps its identity and callbacks across Cap'n Web and the context RPC hop", { timeout: 30_000 }, async () => {
  const result = await build({
    stdin: { resolveDir: new URL("../../", import.meta.url).pathname, contents: worker },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [{
      config: {
        name: "mind",
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "worker.js",
          modules: { "worker.js": { type: "esm", contents: result.outputFiles[0]!.text } },
        },
        env: { ROOM: { type: "durable-object", worker: "mind", exportName: "Room" } },
        exports: { Room: { type: "durable-object", storage: "sqlite" } },
      },
    }],
  });
  try {
    await runtime.ready;
    const left = await runtime.dispatchFetch("https://mind.example/leave");
    expect(await left.json()).toBe(2);
    const finish = await runtime.dispatchFetch("https://mind.example/finish");
    expect(await finish.json()).toBe(2);
    const response = await runtime.dispatchFetch("https://mind.example/");
    if (!response.ok) throw new Error(await response.text());
    expect(await response.json()).toEqual({
      live: { first: 1, second: 2, whileHeld: 0, afterRelease: 1 },
      body: "live answer",
      bodyEnds: 1,
      cancelled: 2,
      counts: {
        bare: [1, 2],
        wrapped: [1, 2],
        fn: [1, 2],
        relay: [1, 2],
        forwarded: [1, 2],
        nested: [1, 2],
        dynamic: [1, 2],
      },
      opened: 2,
      marks: ["left:one", "right:two", "right:three"],
      rejected: true,
      closed: 1,
    });
  } finally {
    await runtime.dispose();
  }
});
