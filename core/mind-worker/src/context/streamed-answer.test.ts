// streamed-answer.test.ts — an answer that crosses Workers RPC through `rpcResponseOf`
// (core/itx/src/iterate-context.ts), in workerd: an HTML page that writes its head, waits, and
// writes its rest. Without `x-iterate-stream: 1` the caller gets it in one piece when it ended,
// as before; with it, the head arrives first and the rest after the wait. And a caller that drops
// such a page in its middle ends the page's own stream, and nothing fails.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const WAIT = 400;

test(
  "an HTML answer with x-iterate-stream: 1 crosses RPC in its pieces, one without it is held whole, and a reader that leaves ends the page's stream, in workerd",
  { timeout: 60_000 },
  async () => {
    await using runtime = await platformAndCaller();
    type Read = { pieces: [number, string][]; error: string | null };
    const read = async (query: string) =>
      (await (await runtime.dispatchFetch(`http://caller.example/read?${query}`)).json()) as Read;

    const held = await read("");
    expect(held.error).toBeNull();
    expect(held.pieces.map(([, text]) => text)).toEqual(["<head></head><body></body>"]);
    expect(held.pieces[0]![0]).toBeGreaterThanOrEqual(WAIT - 50);

    const streamed = await read("stream=1");
    expect(streamed.error).toBeNull();
    expect(streamed.pieces.map(([, text]) => text)).toEqual(["<head></head>", "<body></body>"]);
    expect(streamed.pieces[0]![0]).toBeLessThan(WAIT / 2);
    expect(streamed.pieces[1]![0]).toBeGreaterThanOrEqual(WAIT - 50);

    const left = await read("stream=1&leave=1");
    expect(left).toEqual({ pieces: [[expect.any(Number), "<head></head>"]], error: null });
    // the page's own stream was told that its reader left
    let ended: unknown[] = [];
    for (let attempt = 0; attempt < 100 && ended.length === 0; attempt++) {
      ended = (await (await runtime.dispatchFetch("http://caller.example/ended")).json()) as unknown[];
      if (ended.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(ended).toEqual(["cancelled"]);
  },
);

// "Platform" answers a page through the platform's own `rpcResponseOf`, as a context's `invoke`
// does; the default export is its caller over RPC, and says when each piece arrived
async function platformAndCaller() {
  const worker = await build({
    stdin: {
      contents: [
        'import { WorkerEntrypoint } from "cloudflare:workers";',
        'import { rpcResponseOf } from "../../../itx/src/iterate-context.ts";',
        "const ended = [];",
        "export class Platform extends WorkerEntrypoint {",
        "  page(streamed) {",
        "    const encoder = new TextEncoder();",
        "    let timer;",
        "    const body = new ReadableStream({",
        "      start(controller) {",
        '        controller.enqueue(encoder.encode("<head></head>"));',
        `        timer = setTimeout(() => { controller.enqueue(encoder.encode("<body></body>")); controller.close(); }, ${WAIT});`,
        "      },",
        '      cancel() { clearTimeout(timer); ended.push("cancelled"); },',
        "    });",
        '    const headers = { "content-type": "text/html; charset=utf-8" };',
        '    if (streamed) headers["x-iterate-stream"] = "1";',
        "    return rpcResponseOf(new Response(body, { headers }));",
        "  }",
        "  ended() { return ended; }",
        "}",
        "export default {",
        "  async fetch(request, env, ctx) {",
        "    const url = new URL(request.url);",
        "    const platform = ctx.exports.Platform({ props: {} });",
        '    if (url.pathname === "/ended") return Response.json(await platform.ended());',
        "    const pieces = [];",
        "    let error = null;",
        "    const from = Date.now();",
        "    try {",
        '      const answer = await platform.page(url.searchParams.has("stream"));',
        "      const reader = answer.body.getReader();",
        "      const decoder = new TextDecoder();",
        "      for (;;) {",
        "        const { done, value } = await reader.read();",
        "        if (done) break;",
        "        pieces.push([Date.now() - from, decoder.decode(value)]);",
        '        if (url.searchParams.has("leave")) { await reader.cancel("the page was closed"); break; }',
        "      }",
        "    } catch (failure) {",
        "      error = String(failure);",
        "    }",
        "    return Response.json({ pieces, error });",
        "  },",
        "};",
      ].join("\n"),
      resolveDir: fileURLToPath(new URL(".", import.meta.url).href),
      loader: "js",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:workers", "node:async_hooks"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "caller",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: worker.outputFiles[0]!.text } },
          },
          exports: { Platform: { type: "worker" } },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
