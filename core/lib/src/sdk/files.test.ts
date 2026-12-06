import { expect, test } from "vitest";
import { serveFiles } from "./files.ts";

const INDEX = `<!doctype html>
<html>
  <head>
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/app.css" />
    <script type="module" src="/app.js"></script>
  </head>
  <body></body>
</html>`;

const FILES = {
  "app.css": "body { color: black; }",
  "app.js": 'import "./chunk.js"; console.log("hi");',
  "chunk.js": "export const x = 1;",
  "sw.js": "self.addEventListener('fetch', () => {});",
  "manifest.webmanifest": '{"name":"Test"}',
  "icon.svg": "<svg/>",
};

test("default query versioning (?v=<fileTag>) serves immutable even when page and file branches pass different file maps (Meet pattern)", async () => {
  // Page branch passes a larger file map (e.g. including extra files)
  const pageRes = serveFiles(new Request("https://meet.example.com/", { headers: { accept: "text/html" } }), {
    index: INDEX,
    files: { ...FILES, "extra-only-on-page.js": "export const y = 2;" },
  });
  expect(pageRes.status).toBe(200);
  expect(pageRes.headers.get("cache-control")).toBe("no-cache");
  const html = await pageRes.text();

  // sw.js / manifest / icon are never rewritten
  expect(html).toContain('href="/manifest.webmanifest"');
  expect(html).toContain('href="/icon.svg"');

  const appJsMatch = html.match(/src="(\/app\.js\?v=[^"]+)"/);
  expect(appJsMatch).toBeTruthy();

  // File branch passes a smaller/different file map — per-file tag STILL matches!
  const assetRes = serveFiles(new Request(`https://meet.example.com${appJsMatch![1]}`), {
    files: { "app.js": FILES["app.js"] },
  });
  expect(assetRes.status).toBe(200);
  expect(assetRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await assetRes.text()).toBe(FILES["app.js"]);
});

test("immutablePrefix: true rewrites to /_v/<bundleTag>/<file> and serves relative module imports immutably", async () => {
  const pageRes = serveFiles(new Request("https://dash.example.com/", { headers: { accept: "text/html" } }), {
    index: INDEX,
    files: FILES,
    immutablePrefix: true,
  });
  const html = await pageRes.text();
  const appJsMatch = html.match(/src="(\/_v\/([^/]+)\/app\.js)"/);
  expect(appJsMatch).toBeTruthy();
  const [, appJsPath, bundleTag] = appJsMatch!;

  // Direct rewritten asset
  const appRes = serveFiles(new Request(`https://dash.example.com${appJsPath}`), {
    index: INDEX,
    files: FILES,
    immutablePrefix: true,
  });
  expect(appRes.status).toBe(200);
  expect(appRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");

  // Relative ES module import (`./chunk.js`) inherits `/_v/<bundleTag>/`
  const chunkRes = serveFiles(new Request(`https://dash.example.com/_v/${bundleTag}/chunk.js`), {
    index: INDEX,
    files: FILES,
    immutablePrefix: true,
  });
  expect(chunkRes.status).toBe(200);
  expect(chunkRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await chunkRes.text()).toBe(FILES["chunk.js"]);

  // After a publish changes app.js, an open tab's stale `/_v/<oldTag>/app.js` falls back to no-cache
  const updatedFiles = { ...FILES, "app.js": 'import "./chunk.js"; console.log("v2");' };
  const staleRes = serveFiles(new Request(`https://dash.example.com/_v/${bundleTag}/app.js`), {
    index: INDEX,
    files: updatedFiles,
    immutablePrefix: true,
  });
  expect(staleRes.status).toBe(200);
  expect(staleRes.headers.get("cache-control")).toBe("no-cache");
  expect(await staleRes.text()).toBe(updatedFiles["app.js"]);
});

test("If-None-Match returns 304 and HEAD returns empty body with headers", async () => {
  const first = serveFiles(new Request("https://dash.example.com/app.css"), { files: FILES });
  const etag = first.headers.get("etag")!;
  expect(etag).toBeTruthy();

  const notModified = serveFiles(
    new Request("https://dash.example.com/app.css", { headers: { "if-none-match": etag } }),
    { files: FILES },
  );
  expect(notModified.status).toBe(304);
  expect(await notModified.text()).toBe("");

  const weak = serveFiles(
    new Request("https://dash.example.com/app.css", { headers: { "if-none-match": `W/${etag}` } }),
    { files: FILES },
  );
  expect(weak.status).toBe(304);

  const head = serveFiles(new Request("https://dash.example.com/app.css", { method: "HEAD" }), {
    files: FILES,
  });
  expect(head.status).toBe(200);
  expect(head.headers.get("etag")).toBe(etag);
  expect(await head.text()).toBe("");
});
