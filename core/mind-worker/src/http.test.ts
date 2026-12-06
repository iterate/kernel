// THE MIND'S HOST ENTRANCE (./http.ts `hostRequestOf`): only the mind's own request keeps its mark.
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER } from "iterate/lib";
import { expect, test } from "vitest";
import { clientModuleResponse, hostRequestOf } from "./http.ts";

const mark = JSON.stringify({ chain: "a chain", depth: 5, at: Date.now(), to: "app.example.org" });

test("a mark from outside is taken off, the mind's own is kept and resumed, and a request with none goes as it came", () => {
  const visitor = hostRequestOf(
    new Request("https://app.example.org/", { headers: { [ITERATE_CAUSE_HEADER]: mark } }),
  );
  const own = hostRequestOf(
    new Request("https://app.example.org/", {
      headers: { [ITERATE_CAUSE_HEADER]: mark, [ITX_OWN_HEADER]: "1" },
    }),
  );
  const plain = new Request("https://app.example.org/", { headers: { "x-plain": "kept" } });
  expect({
    visitor: [visitor.request.headers.get(ITERATE_CAUSE_HEADER), visitor.cause],
    own: [own.request.headers.get(ITERATE_CAUSE_HEADER), own.cause?.depth, own.cause?.chain],
    plain: hostRequestOf(plain),
  }).toEqual({
    visitor: [null, undefined],
    own: [mark, 6, "a chain"],
    plain: { request: plain, cause: undefined },
  });
});

test("/.iterate/client.js re-exports the client at its content address, which is kept for good", async () => {
  const shim = await (await clientModuleResponse(new Request("https://app.example.org/.iterate/client.js"))).text();
  const version = /^export \* from "\/\.iterate\/client\.js\?v=([0-9a-f]{12})";\n$/.exec(shim)![1];
  const kept = await clientModuleResponse(new Request(`https://app.example.org/.iterate/client.js?v=${version}`));
  expect(kept.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  const other = await clientModuleResponse(new Request("https://app.example.org/.iterate/client.js?v=000000000000"));
  expect(other.headers.get("cache-control")).toBe("public, max-age=300");
  expect(await other.text()).toBe(await kept.text());
});

test("/.iterate/client.js at its version is iterate/client as one module that a browser imports with no import map, with no default export", async () => {
  const shim = await (await clientModuleResponse(new Request("https://app.example.org/.iterate/client.js"))).text();
  const answer = await clientModuleResponse(new Request(`https://app.example.org${/"([^"]+)"/.exec(shim)![1]}`));
  expect(answer.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  const code = await answer.text();
  expect(code.length).toBeLessThan(150_000);
  expect(code).not.toMatch(/\bfrom\s*["'](?!data:)/);
  const client = await import(`data:text/javascript;base64,${btoa(unescape(encodeURIComponent(code)))}`);
  expect(typeof client.connectLiveState).toBe("function");
  // the small module is `export *`, which takes no default: a default here would be lost
  expect("default" in client).toBe(false);
  expect((await clientModuleResponse(new Request("https://app.example.org/.iterate/client.js", { method: "POST" }))).status).toBe(405);
});
