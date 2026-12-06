// files.ts — AN APP'S FILES, SERVED WITH NO BUILD. A config's module imports them (`import index
// from "./index.html"`, `import files from "./public/"`: the loader makes a file its text or its
// bytes, and a folder every file under it by path) and hands them here from its `fetch`.

import { matchesIfNoneMatch } from "../lib.ts";

const CONTENT_TYPES: Record<string, string> = {
  avif: "image/avif",
  css: "text/css; charset=utf-8",
  gif: "image/gif",
  htm: "text/html; charset=utf-8",
  html: "text/html; charset=utf-8",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  md: "text/markdown; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  otf: "font/otf",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  txt: "text/plain; charset=utf-8",
  wasm: "application/wasm",
  wav: "audio/wav",
  webm: "video/webm",
  webmanifest: "application/manifest+json",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
  xml: "application/xml",
};

/** A file as the loader hands it over: its text, or its bytes when it is not text. */
export type FileContent = string | Uint8Array;

/** One tag per content, worked out once: a file is the same object for the isolate's life. */
const tagsByBytes = new WeakMap<Uint8Array, string>();
const tagsByText = new Map<string, string>();

function tagOf(content: FileContent): string {
  const known = typeof content === "string" ? tagsByText.get(content) : tagsByBytes.get(content);
  if (known) return known;
  let djb2 = 5381;
  let fnv1a = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    const code = typeof content === "string" ? content.charCodeAt(i) : content[i]!;
    djb2 = ((djb2 << 5) + djb2 + code) | 0;
    fnv1a = Math.imul(fnv1a ^ code, 0x01000193);
  }
  const tag = `"${(djb2 >>> 0).toString(36)}-${(fnv1a >>> 0).toString(36)}-${content.length.toString(36)}"`;
  if (typeof content === "string") tagsByText.set(content, tag);
  else tagsByBytes.set(content, tag);
  return tag;
}

/** One bundle tag per `files` map, so `/_v/<bundleTag>/<path>` serves immutable assets and keeps
 *  every relative ES module import (`./foo.js`) under the same immutable prefix. */
const bundleTagCache = new Map<string, string>();
const rewrittenIndexCache = new Map<string, string>();
const VERSIONED_PREFIX = "_v/";
const REWRITABLE_ASSET_EXT = /\.(?:js|mjs|css|woff2?|png|jpe?g|webp|avif)$/i;

function unquotedTag(content: FileContent): string {
  return tagOf(content).slice(1, -1);
}

function bundleTagOf(files: Record<string, FileContent>): string {
  const keys = Object.keys(files).sort();
  let signature = "";
  for (const key of keys) signature += `${key}:${unquotedTag(files[key]!)};`;
  let tag = bundleTagCache.get(signature);
  if (!tag) {
    tag = unquotedTag(signature);
    if (bundleTagCache.size > 100) bundleTagCache.clear();
    bundleTagCache.set(signature, tag);
  }
  return tag;
}

function rewriteIndexAssets(
  html: string,
  files: Record<string, FileContent>,
  bundleTag: string,
  immutablePrefix: boolean,
): string {
  const cacheKey = `${immutablePrefix ? "p" : "q"}:${bundleTag}:${unquotedTag(html)}`;
  const cached = rewrittenIndexCache.get(cacheKey);
  if (cached) return cached;
  // Rewrite root-relative `href="/file"` and `src="/file"` for files present in `app.files`
  // (excluding sw.js / manifest / icon) so browsers cache them immutably:
  // - Default (`?v=<bundleTag>`): preserves the single-segment pathname for apps whose routers
  //   only forward `/<file>.<ext>` to `serveFiles` (e.g. Meet).
  // - `immutablePrefix: true` (`/_v/<bundleTag>/<file>`): for apps that forward all paths to
  //   `serveFiles` (e.g. Dash), so relative ES module imports (`./foo.js`) also inherit the prefix.
  const rewritten = html.replace(
    /\b(href|src)="\/([^"?#]+)"/g,
    (match, attr: string, file: string) => {
      if (
        file === "sw.js" ||
        file === "service-worker.js" ||
        !REWRITABLE_ASSET_EXT.test(file) ||
        !Object.hasOwn(files, file)
      )
        return match;
      return immutablePrefix
        ? `${attr}="/${VERSIONED_PREFIX}${bundleTag}/${file}"`
        : `${attr}="/${file}?v=${unquotedTag(files[file]!)}"`;
    },
  );
  if (rewrittenIndexCache.size > 100) rewrittenIndexCache.clear();
  rewrittenIndexCache.set(cacheKey, rewritten);
  return rewritten;
}

/** THE ANSWER TO A REQUEST FOR ONE OF AN APP'S FILES. A path that names a file of `files` gets that
 *  file, typed by its extension. Versioned requests (`?v=<bundleTag>` or `/_v/<bundleTag>/<file>`)
 *  carry `private, max-age=31536000, immutable` when `<bundleTag>` matches the current bundle, so
 *  repeat loads hit disk cache with zero network requests. Set `immutablePrefix: true` when the
 *  caller forwards all paths to `serveFiles` so relative ES module imports also inherit the prefix. */
export function serveFiles(
  request: Request,
  app: { index?: string; files?: Record<string, FileContent>; immutablePrefix?: boolean },
): Response {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  const url = new URL(request.url);
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).slice(1);
  } catch {
    return new Response("Not found\n", { status: 404 });
  }
  const bundleTag = app.files ? bundleTagOf(app.files) : undefined;
  let immutable = false;
  if (app.files && path.startsWith(VERSIONED_PREFIX)) {
    const rest = path.slice(VERSIONED_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const requestedTag = rest.slice(0, slash);
      const innerPath = rest.slice(slash + 1);
      if (Object.hasOwn(app.files, innerPath)) {
        path = innerPath;
        immutable = requestedTag === bundleTag || requestedTag === unquotedTag(app.files[innerPath]!);
      }
    }
  }
  const named = Boolean(app.files && Object.hasOwn(app.files, path));
  if (named && !immutable) {
    const v = url.searchParams.get("v");
    if (v && (v === bundleTag || v === unquotedTag(app.files![path]!))) immutable = true;
  }
  const navigation =
    request.headers.get("sec-fetch-mode") === "navigate" ||
    (request.headers.get("accept") || "").includes("text/html");
  const rawContent = named ? app.files![path] : navigation || !path ? app.index : undefined;
  // an empty file is a file, and an empty page a page
  if (typeof rawContent !== "string" && !(rawContent instanceof Uint8Array))
    return new Response("Not found\n", { status: 404 });
  const content =
    !named && typeof rawContent === "string" && app.files && bundleTag
      ? rewriteIndexAssets(rawContent, app.files, bundleTag, app.immutablePrefix === true)
      : rawContent;
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const headers = {
    // `index` answers for a path that names no file, whatever the path's extension
    "content-type": named
      ? CONTENT_TYPES[extension] || "application/octet-stream"
      : CONTENT_TYPES.html!,
    etag: tagOf(content),
    "cache-control": immutable ? "private, max-age=31536000, immutable" : "no-cache",
  };
  if (matchesIfNoneMatch(request.headers.get("if-none-match"), headers.etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : (content as BodyInit), { headers });
}
