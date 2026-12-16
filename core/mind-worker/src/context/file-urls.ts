import { DurableObjectNameCodec, signClaims, verifyClaims } from "core-itx";
import { codedError, errorCode } from "iterate/lib";
import { mindApiUrlOf } from "iterate/mind-api";
import * as v from "valibot";

export const FILES_PATH = "/api/files/";

const FileUrlClaims = v.object({
  kind: v.literal("file-url"),
  key: v.pipe(v.string(), v.minLength(1)),
  method: v.picklist(["GET", "PUT"]),
  exp: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  recordOn: v.optional(v.pipe(v.string(), v.startsWith("/"))),
  createOnly: v.optional(v.literal(true)),
});

const DEFAULT_FILE_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

const CREATE_ONLY_RECORD_ON_META = "iterate-create-only-record-on";

function createOnlyIdempotencyKey(key: string, version: string): string {
  return `itx/file-set:${JSON.stringify([key, version])}`;
}

const CREATE_ONLY_PREFLIGHT_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "PUT",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
} as const;

const INLINE_PASSIVE_MEDIA = new Set([
  "application/pdf",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/x-icon",
]);

function isPassiveInlineMedia(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return (
    INLINE_PASSIVE_MEDIA.has(mime) ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/")
  );
}

function isAllowedCreateOnlyPreflight(headers: Headers): boolean {
  if (headers.get("access-control-request-method")?.trim().toUpperCase() !== "PUT") return false;
  const requestedHeaders = headers.get("access-control-request-headers");
  if (!requestedHeaders) return true;
  return requestedHeaders
    .split(",")
    .map((header) => header.trim().toLowerCase())
    .filter(Boolean)
    .every((header) => header === "content-type");
}

export async function signedFileUrl(input: {
  secret: string;
  controlPlaneHostname: string;
  key: string;
  method: "GET" | "PUT";
  expiresInSeconds?: number;
  recordOn?: string;
  createOnly?: boolean;
}): Promise<{ url: string; expiresAt: string }> {
  if (input.createOnly !== undefined && typeof input.createOnly !== "boolean")
    throw codedError("INVALID_INPUT", "signedFileUrl: createOnly must be a boolean");
  if (input.createOnly && input.method !== "PUT")
    throw codedError("INVALID_INPUT", "signedFileUrl: createOnly is only allowed for PUT");
  if (input.method === "PUT" && input.recordOn !== undefined)
    DurableObjectNameCodec.parse(input.recordOn);
  const url = new URL(
    `${mindApiUrlOf(input.controlPlaneHostname)}/files/${input.key.split("/").map(encodeURIComponent).join("/")}`,
  );
  const exp = Math.floor(
    Date.now() / 1000 + (input.expiresInSeconds ?? DEFAULT_FILE_URL_TTL_SECONDS),
  );
  const token = await signClaims(
    {
      kind: "file-url",
      key: input.key,
      method: input.method,
      exp,
      ...(input.recordOn && input.recordOn !== "/" && { recordOn: input.recordOn }),
      ...(input.createOnly && { createOnly: true as const }),
    },
    input.secret,
  );
  url.searchParams.set("token", token);
  return { url: url.href, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function serveMindFileRequest(input: {
  bucket: R2Bucket;
  secret: string;
  recordUpload: (
    file: { path: string; size: number; contentType: string; etag: string },
    context: string,
    idempotencyKey?: string,
  ) => Promise<unknown>;
  request: Request;
}): Promise<Response> {
  const answer = await fileAnswer(input);
  answer.headers.set(
    "content-security-policy",
    "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
  );
  answer.headers.set("x-content-type-options", "nosniff");
  return answer;
}

async function fileAnswer(input: Parameters<typeof serveMindFileRequest>[0]) {
  const { request } = input;
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token) return new Response("a signed file URL carries ?token=…\n", { status: 400 });
  const parsed = v.safeParse(FileUrlClaims, await verifyClaims(token, input.secret));
  if (!parsed.success) return new Response("Forbidden\n", { status: 403 });
  const claims = parsed.output;
  if (claims.createOnly && claims.method !== "PUT")
    return new Response("Forbidden\n", { status: 403 });
  let requestKey: string;
  try {
    requestKey = decodeURIComponent(url.pathname.slice(FILES_PATH.length));
  } catch {
    return new Response("Forbidden\n", { status: 403 });
  }
  if (claims.key !== requestKey || claims.exp * 1000 <= Date.now())
    return new Response("Forbidden\n", { status: 403 });

  if (request.method === "OPTIONS") {
    if (
      claims.method !== "PUT" ||
      !claims.createOnly ||
      !isAllowedCreateOnlyPreflight(request.headers)
    )
      return new Response("Forbidden\n", { status: 403 });
    return new Response(null, { status: 204, headers: CREATE_ONLY_PREFLIGHT_HEADERS });
  }

  const method = request.method === "HEAD" ? "GET" : request.method;
  if (claims.method !== method) return new Response("Forbidden\n", { status: 403 });
  const { key } = claims;

  if (claims.method === "PUT") {
    const corsHeaders = claims.createOnly ? { "access-control-allow-origin": "*" } : undefined;
    // A signed upload can outlive the context that would receive its receipt.
    // Validate the destination before committing any bytes to the bucket.
    const recordOn = claims.recordOn ?? "/";
    try {
      DurableObjectNameCodec.parse(recordOn);
    } catch (error) {
      if (errorCode(error) !== "INVALID_CONTEXT") throw error;
      return new Response("Invalid upload context\n", { status: 400, headers: corsHeaders });
    }
    const contentType = request.headers.get("content-type") || "application/octet-stream";
    const rawLength = request.headers.get("content-length");
    const length = rawLength !== null && /^\d+$/.test(rawLength.trim()) ? Number(rawLength) : NaN;
    const requestLength = Number.isSafeInteger(length)
      ? length
      : request.body === null && rawLength === null
        ? 0
        : NaN;
    const body =
      request.body && Number.isSafeInteger(length) && typeof FixedLengthStream === "function"
        ? request.body.pipeThrough(new FixedLengthStream(length))
        : request.body;
    const path = `/${claims.key}`;
    const object = claims.createOnly
      ? await input.bucket.put(key, body, {
          httpMetadata: { contentType },
          customMetadata: { [CREATE_ONLY_RECORD_ON_META]: recordOn },
          onlyIf: { etagDoesNotMatch: "*" },
        })
      : await input.bucket.put(key, body, { httpMetadata: { contentType } });
    if (!object) {
      if (!claims.createOnly)
        return new Response("Precondition Failed\n", { status: 412, headers: corsHeaders });
      const existing = await input.bucket.head(key);
      const existingContentType = existing?.httpMetadata?.contentType || "application/octet-stream";
      if (
        !existing ||
        !existing.version ||
        existing.customMetadata?.[CREATE_ONLY_RECORD_ON_META] !== recordOn ||
        existingContentType !== contentType ||
        existing.size !== requestLength
      )
        return new Response("Conflict\n", { status: 409, headers: corsHeaders });
      await input.recordUpload(
        { path, size: existing.size, contentType: existingContentType, etag: existing.etag },
        recordOn,
        createOnlyIdempotencyKey(key, existing.version),
      );
      return new Response("Precondition Failed\n", { status: 412, headers: corsHeaders });
    }
    if (claims.createOnly) {
      const storedContentType = object.httpMetadata?.contentType || contentType;
      await input.recordUpload(
        { path, size: object.size, contentType: storedContentType, etag: object.etag },
        recordOn,
        createOnlyIdempotencyKey(key, object.version),
      );
      return Response.json(
        { path, contentType: storedContentType, size: object.size },
        { headers: corsHeaders },
      );
    }
    await input.recordUpload(
      { path, size: object.size, contentType, etag: object.etag },
      recordOn,
    );
    return Response.json({ path, contentType, size: object.size }, { headers: corsHeaders });
  }
  const rangeHeader = request.headers.get("range");
  const object = await input.bucket.get(key, rangeHeader ? { range: request.headers } : {});
  if (!object) return new Response("Not found\n", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, no-store");
  const contentType = headers.get("content-type") || "application/octet-stream";
  headers.set("content-type", contentType);
  const disposition = headers.get("content-disposition");
  if (isPassiveInlineMedia(contentType)) {
    if (!disposition) headers.set("content-disposition", "inline");
  } else {
    headers.set(
      "content-disposition",
      disposition ? disposition.replace(/^[^;]*/, "attachment") : "attachment",
    );
  }
  let status = 200;
  const range = rangeHeader ? object.range : undefined;
  if (range && "offset" in range) {
    const offset = range.offset ?? 0;
    const length = range.length ?? object.size - offset;
    headers.set(
      "content-range",
      `bytes ${String(offset)}-${String(offset + length - 1)}/${String(object.size)}`,
    );
    headers.set("content-length", String(length));
    status = 206;
  } else if (range && "suffix" in range) {
    const length = Math.min(range.suffix, object.size);
    headers.set(
      "content-range",
      `bytes ${String(object.size - length)}-${String(object.size - 1)}/${String(object.size)}`,
    );
    headers.set("content-length", String(length));
    status = 206;
  } else headers.set("content-length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { status, headers });
}
