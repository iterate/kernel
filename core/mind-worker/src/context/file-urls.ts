import { DurableObjectNameCodec, signClaims, verifyClaims } from "core-itx";
import { errorCode } from "iterate/lib";
import { mindApiUrlOf } from "iterate/mind-api";
import * as v from "valibot";

export const FILES_PATH = "/api/files/";

const FileUrlClaims = v.object({
  kind: v.literal("file-url"),
  key: v.pipe(v.string(), v.minLength(1)),
  method: v.picklist(["GET", "PUT"]),
  exp: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  recordOn: v.optional(v.pipe(v.string(), v.startsWith("/"))),
});

const DEFAULT_FILE_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

export async function signedFileUrl(input: {
  secret: string;
  controlPlaneHostname: string;
  key: string;
  method: "GET" | "PUT";
  expiresInSeconds?: number;
  recordOn?: string;
}): Promise<{ url: string; expiresAt: string }> {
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
  ) => Promise<unknown>;
  request: Request;
}): Promise<Response> {
  const answer = await fileAnswer(input);
  answer.headers.set(
    "content-security-policy",
    "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
  );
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
  const requestKey = decodeURIComponent(url.pathname.slice(FILES_PATH.length));
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (claims.key !== requestKey || claims.method !== method || claims.exp * 1000 <= Date.now())
    return new Response("Forbidden\n", { status: 403 });
  const { key } = claims;

  if (claims.method === "PUT") {
    // A signed upload can outlive the context that would receive its receipt.
    // Validate the destination before committing any bytes to the bucket.
    const recordOn = claims.recordOn ?? "/";
    try {
      DurableObjectNameCodec.parse(recordOn);
    } catch (error) {
      if (errorCode(error) !== "INVALID_CONTEXT") throw error;
      return new Response("Invalid upload context\n", { status: 400 });
    }
    const contentType = request.headers.get("content-type") || "application/octet-stream";
    const length = Number(request.headers.get("content-length") ?? NaN);
    const body =
      request.body && Number.isSafeInteger(length)
        ? request.body.pipeThrough(new FixedLengthStream(length))
        : request.body;
    const object = await input.bucket.put(key, body, { httpMetadata: { contentType } });
    const path = `/${claims.key}`;
    await input.recordUpload(
      { path, size: object.size, contentType, etag: object.etag },
      recordOn,
    );
    return Response.json({ path, contentType, size: object.size });
  }
  const rangeHeader = request.headers.get("range");
  const object = await input.bucket.get(key, rangeHeader ? { range: request.headers } : {});
  if (!object) return new Response("Not found\n", { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, no-store");
  if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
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
