// capnweb-answer-body.test.ts — a streamed answer of a held capnweb connection, in workerd
// (./fixtures/capnweb-answer-body.ts). A context keeps a connection's WebSocket open, and lets it
// go 30 s after its last use, so that it does not stay in memory, billed (core-itx residency.ts).
// An answer whose body still arrives is a use: on 26 Nov 2026 every model answer of iterate.com's
// agents that took longer than 30 s was cut ("ReadableStream received over RPC disconnected
// prematurely"), because the release counted only the call that opened the connection.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const linesOf = (count: number) => Array.from({ length: count }, (_, line) => `${line}\n`).join("");

test.concurrent(
  "a body that takes 36 s arrives whole, and its connection is let go after it",
  { timeout: 120_000 },
  async () => {
    await using mind = await mindWithUpstream();
    const answer = await mind.answer({ lines: 72, everyMs: 500 });
    expect(await answer.text()).toBe(linesOf(72));
    // let go after the body's end, not before: one socket, closed once the context is quiet
    expect(await mind.seen()).toMatchObject({ opened: 1, closed: 0 });
    expect(await mind.seenWhen(({ closed }) => closed === 1)).toMatchObject({ opened: 1 });
  },
);

test.concurrent(
  "a short body arrives whole, and a body that its reader drops ends at the upstream",
  { timeout: 120_000 },
  async () => {
    await using mind = await mindWithUpstream();
    const short = await mind.answer({ lines: 3, everyMs: 10 });
    expect(await short.text()).toBe(linesOf(3));
    // a bare stream, with no Response around it, crosses Workers RPC as the byte stream it was
    const bare = await mind.answer({ lines: 3, everyMs: 10 }, "stream");
    expect(await bare.text()).toBe(linesOf(3));

    const dropped = await mind.answer({ lines: 1000, everyMs: 100 });
    const reader = dropped.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toMatch(/^0\n/);
    await reader.cancel();
    // the upstream stops making the body, and the connection is let go like any quiet one
    expect(await mind.seenWhen(({ bodiesCancelled }) => bodiesCancelled === 1)).toMatchObject({
      opened: 1,
    });
    expect(await mind.seenWhen(({ closed }) => closed === 1)).toMatchObject({ opened: 1 });
  },
);

// A socket its holder keeps (`{ keep: true }`) is not let go: the meld holds one to another mind
// while a person of its mind is there (on 5 Dec 2026 every meld socket ended 30 s after its last
// send, and the people it carried with it).
test.concurrent(
  "a kept socket stays past the release that closes an idle one, until its holder closes it",
  { timeout: 120_000 },
  async () => {
    await using mind = await mindWithUpstream();
    expect(await mind.call("/ping", "/kept", true)).toBe("pong");
    const calledAt = Date.now();
    expect(await mind.call("/ping", "/idle", false)).toBe("pong");
    const idleClosed = await mind.seenWhen(({ byPath }) => byPath["/idle"]?.closed === 1);
    expect(Date.now() - calledAt).toBeGreaterThanOrEqual(25_000);
    expect(idleClosed.byPath["/kept"]).toEqual({ opened: 1, closed: 0 });
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    expect((await mind.seen()).byPath["/kept"]).toEqual({ opened: 1, closed: 0 });
    // the same socket answers, and the holder's close ends it
    expect(await mind.call("/ping", "/kept", true)).toBe("pong");
    await mind.call("/close", "/kept", true);
    expect(
      (await mind.seenWhen(({ byPath }) => byPath["/kept"]?.closed === 1)).byPath["/kept"],
    ).toEqual({ opened: 1, closed: 1 });
  },
);

test.concurrent(
  "a kept socket that breaks keeps nothing, and a call after a break or a close keeps it again",
  { timeout: 120_000 },
  async () => {
    await using mind = await mindWithUpstream();
    expect(await mind.call("/ping", "/kept", true)).toBe("pong");
    expect(await mind.keeps()).toBe(true);
    await mind.drop("/kept");
    await mind.seenWhen(({ byPath }) => byPath["/kept"]?.closed === 1);
    await mind.until(async () => (await mind.keeps()) === false);

    expect(await mind.call("/ping", "/kept", true)).toBe("pong");
    expect((await mind.seen()).byPath["/kept"]).toEqual({ opened: 2, closed: 1 });
    expect(await mind.keeps()).toBe(true);
    await mind.call("/close", "/kept", true);
    expect(await mind.keeps()).toBe(false);

    expect(await mind.call("/ping", "/kept", true)).toBe("pong");
    expect(await mind.keeps()).toBe(true);
    expect((await mind.seen()).byPath["/kept"]?.opened).toBe(3);
  },
);

type Seen = {
  opened: number;
  closed: number;
  bodiesCancelled: number;
  byPath: Record<string, { opened: number; closed: number }>;
};

async function mindWithUpstream() {
  const bundled = await build({
    entryPoints: [
      fileURLToPath(new URL("./fixtures/capnweb-answer-body.ts", import.meta.url).href),
    ],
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
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm" as const, contents: bundled.outputFiles[0]!.text },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            UPSTREAM: { type: "durable-object", worker: "mind", exportName: "Upstream" },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            Upstream: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  const seen = async () =>
    (await (await runtime.dispatchFetch("http://mind.test/seen")).json()) as Seen;
  return {
    answer: (
      { lines, everyMs }: { lines: number; everyMs: number },
      as: "answer" | "stream" = "answer",
    ) => runtime.dispatchFetch(`http://mind.test/${as}?lines=${lines}&everyMs=${everyMs}`),
    call: async (verb: "/ping" | "/close", at: string, keep: boolean) =>
      (await (
        await runtime.dispatchFetch(`http://mind.test${verb}?at=${at}${keep ? "&keep=1" : ""}`)
      ).json()) as unknown,
    keeps: async () => (await (await runtime.dispatchFetch("http://mind.test/keeps")).json()) as boolean,
    drop: (at: string) => runtime.dispatchFetch(`http://mind.test/drop?at=${at}`),
    /** Asked each tenth of a second, for 10 s at most. */
    until: async (reached: () => Promise<boolean>) => {
      for (let attempt = 0; !(await reached()); attempt++) {
        if (attempt === 100) throw new Error("not reached in 10 s");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    seen,
    /** What the upstream saw once `reached` holds: asked each half second, for 45 s at most. */
    seenWhen: async (reached: (seen: Seen) => boolean) => {
      for (let attempt = 0; ; attempt++) {
        const now = await seen();
        if (reached(now)) return now;
        if (attempt === 90) throw new Error(`not reached in 45 s: ${JSON.stringify(now)}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}
