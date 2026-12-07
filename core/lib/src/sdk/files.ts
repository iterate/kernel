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

export type FileContent = string | Uint8Array;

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
  if (typeof rawContent !== "string" && !(rawContent instanceof Uint8Array))
    return new Response("Not found\n", { status: 404 });
  const content =
    !named && typeof rawContent === "string" && app.files && bundleTag
      ? rewriteIndexAssets(rawContent, app.files, bundleTag, app.immutablePrefix === true)
      : rawContent;
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const headers = {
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
