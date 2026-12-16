import { signClaims } from "core-itx";
import { afterEach, expect, test, vi } from "vitest";
import { serveMindFileRequest, signedFileUrl } from "./file-urls.ts";

const upload = { controlPlaneHostname: "iterate.example.org", secret: "local test fixture", method: "PUT", key: "record/slot" } as const;
const SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

type Entry = { bytes: Uint8Array; contentType: string; contentDisposition?: string; etag: string };

afterEach(() => vi.unstubAllGlobals());

function memoryBucket() {
  const store = new Map<string, Entry>();
  const put = vi.fn(async (key: string, value: BodyInit | null, options?: { httpMetadata?: { contentType?: string; contentDisposition?: string }; onlyIf?: { etagDoesNotMatch?: string } }) => {
    if (options?.onlyIf?.etagDoesNotMatch === "*" && store.has(key)) return null;
    const bytes = value === null ? new Uint8Array(0) : new Uint8Array(await new Response(value).arrayBuffer());
    const entry: Entry = {
      bytes,
      contentType: options?.httpMetadata?.contentType || "application/octet-stream",
      contentDisposition: options?.httpMetadata?.contentDisposition,
      etag: `etag-${store.size + 1}`,
    };
    store.set(key, entry);
    return { size: bytes.byteLength, etag: entry.etag };
  });
  const get = vi.fn(async (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    return {
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      body: new Response(entry.bytes).body,
      writeHttpMetadata(h: Headers) {
        h.set("content-type", entry.contentType);
        if (entry.contentDisposition) h.set("content-disposition", entry.contentDisposition);
      },
    };
  });
  return { store, put, get, asBucket: () => ({ put, get }) as unknown as R2Bucket };
}

const serve = (request: Request, bucket = memoryBucket(), recordUpload = vi.fn(async () => {})) =>
  serveMindFileRequest({ request, secret: upload.secret, bucket: bucket.asBucket(), recordUpload });

function stubFixedLengthStream() {
  const lengths: number[] = [];
  vi.stubGlobal("FixedLengthStream", class extends TransformStream<Uint8Array, Uint8Array> {
    constructor(n: number) { super(); lengths.push(n); }
  });
  return lengths;
}

test("retired context is refused on sign and earlier PUT stores no bytes", async () => {
  const retired = "/devices/desk";
  await expect(signedFileUrl({ ...upload, recordOn: retired })).rejects.toMatchObject({ code: "INVALID_CONTEXT" });
  const token = await signClaims(
    { kind: "file-url", key: upload.key, method: upload.method, recordOn: retired, exp: Math.floor(Date.now() / 1000) + 60 },
    upload.secret,
  );
  const bucket = memoryBucket();
  const recordUpload = vi.fn(async () => {});
  const res = await serve(new Request(`https://iterate.example.org/api/files/${upload.key}?token=${token}`, { method: "PUT" }), bucket, recordUpload);
  expect(res.status).toBe(400);
  expect(bucket.put).not.toHaveBeenCalled();
  expect(recordUpload).not.toHaveBeenCalled();
});

test.each(["/", "/gadgets/live/desk"])("valid default PUT records once on %s without CORS or onlyIf", async (recordOn) => {
  const { url } = await signedFileUrl({ ...upload, recordOn });
  const bucket = memoryBucket();
  const recordUpload = vi.fn(async () => {});
  const res = await serve(new Request(url, { method: "PUT" }), bucket, recordUpload);
  expect(res.status).toBe(200);
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
  expect(bucket.put).toHaveBeenCalledWith(upload.key, null, expect.not.objectContaining({ onlyIf: expect.anything() }));
  expect(recordUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/" + upload.key, size: 0 }), recordOn);
});

test("createOnly is refused for GET on sign and forged token", async () => {
  await expect(signedFileUrl({ ...upload, method: "GET", createOnly: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const forged = await signClaims(
    { kind: "file-url", key: upload.key, method: "GET", createOnly: true, exp: Math.floor(Date.now() / 1000) + 60 },
    upload.secret,
  );
  const res = await serve(new Request(`https://iterate.example.org/api/files/${upload.key}?token=${forged}`, { method: "GET" }));
  expect(res.status).toBe(403);
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
});

test.each([
  { key: upload.key, recordOn: "/gadgets/live/desk", contentType: "image/png", size: 5, text: "hello", makeBody: () => new TextEncoder().encode("hello"), replayBody: new TextEncoder().encode("overwrite") },
  { key: "empty/stream", recordOn: "/", contentType: "application/octet-stream", size: 0, text: "", makeBody: () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } }), replayBody: null },
])("createOnly PUT streams $size-byte body via FixedLengthStream, returns CORS receipt, and refuses replay with 412", async ({ key, recordOn, contentType, size, text, makeBody, replayBody }) => {
  const lengths = stubFixedLengthStream();
  const bucket = memoryBucket();
  const recordUpload = vi.fn(async () => {});
  const { url } = await signedFileUrl({ ...upload, key, createOnly: true, recordOn });

  const first = await serve(
    new Request(url, { method: "PUT", headers: { origin: "null", "content-type": contentType, "content-length": String(size) }, body: makeBody(), duplex: "half" } as RequestInit),
    bucket,
    recordUpload,
  );
  expect(first.status).toBe(200);
  expect(first.headers.get("access-control-allow-origin")).toBe("*");
  expect(first.headers.get("access-control-allow-credentials")).toBeNull();
  expect(await first.json()).toEqual({ path: "/" + key, contentType, size });
  expect(lengths).toEqual([size]);
  expect(bucket.put).toHaveBeenCalledWith(key, expect.any(ReadableStream), { httpMetadata: { contentType }, onlyIf: { etagDoesNotMatch: "*" } });
  expect(recordUpload).toHaveBeenCalledExactlyOnceWith({ path: "/" + key, size, contentType, etag: "etag-1" }, recordOn);

  const replay = await serve(
    new Request(url, { method: "PUT", headers: { origin: "https://shell.example.org", "content-type": contentType, "content-length": String(replayBody?.byteLength ?? 0) }, body: replayBody }),
    bucket,
    recordUpload,
  );
  expect(replay.status).toBe(412);
  expect(replay.headers.get("access-control-allow-origin")).toBe("*");
  expect(replay.headers.get("access-control-allow-credentials")).toBeNull();
  expect(recordUpload).toHaveBeenCalledTimes(1);
  expect(new TextDecoder().decode(bucket.store.get(key)?.bytes)).toBe(text);
});

test("CORS OPTIONS allows exact signed createOnly PUT and rejects invalid preflights", async () => {
  const valid = await signedFileUrl({ ...upload, createOnly: true });
  for (const [origin, reqHeaders] of [["https://shell.example.org", "content-type"], ["null", "Content-Type"], ["null", undefined]] as const) {
    const headers: Record<string, string> = { origin, "access-control-request-method": "PUT", ...(reqHeaders ? { "access-control-request-headers": reqHeaders } : {}) };
    const res = await serve(new Request(valid.url, { method: "OPTIONS", headers }));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("PUT");
    expect(res.headers.get("access-control-allow-headers")).toBe("content-type");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  }

  const wrongKey = new URL(valid.url);
  wrongKey.pathname = "/api/files/record/other";
  const rejected: Array<[string, string, Record<string, string>, number]> = [
    ["missing token", "https://iterate.example.org/api/files/record/slot", {}, 400],
    ["wrong sig", (await signedFileUrl({ ...upload, secret: "other", createOnly: true })).url, {}, 403],
    ["expired", (await signedFileUrl({ ...upload, createOnly: true, expiresInSeconds: -10 })).url, {}, 403],
    ["wrong key", wrongKey.href, {}, 403],
    ["GET token", (await signedFileUrl({ ...upload, method: "GET" })).url, {}, 403],
    ["non-createOnly", (await signedFileUrl({ ...upload })).url, {}, 403],
    ["wrong method", valid.url, { "access-control-request-method": "POST" }, 403],
    ["extra header", valid.url, { "access-control-request-headers": "content-type, authorization" }, 403],
  ];
  for (const [label, url, extra, status] of rejected) {
    const res = await serve(new Request(url, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "PUT", ...extra } }));
    expect(res.status, label).toBe(status);
    expect(res.headers.get("access-control-allow-origin"), label).toBeNull();
    expect(res.headers.get("access-control-allow-credentials"), label).toBeNull();
  }
});

test.each([
  ["text/html", "attachment"], ["text/html; charset=utf-8", "attachment"], ["application/xhtml+xml", "attachment"],
  ["text/javascript", "attachment"], ["image/svg+xml", "attachment"], ["application/octet-stream", "attachment"],
  ["image/png", "inline"], ["image/webp", "inline"], ["audio/mpeg", "inline"], ["video/mp4", "inline"], ["application/pdf", "inline"],
])("direct GET for %s sets nosniff, sandbox CSP, and content-disposition=%s", async (contentType, disposition) => {
  const bucket = memoryBucket();
  bucket.store.set(upload.key, {
    bytes: new TextEncoder().encode("payload"),
    contentType,
    contentDisposition: disposition === "attachment" ? "inline" : undefined,
    etag: "etag-get",
  });
  const { url } = await signedFileUrl({ ...upload, method: "GET" });
  const res = await serve(new Request(url, { method: "GET" }), bucket);
  expect(res.status).toBe(200);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
  expect(res.headers.get("content-disposition")).toBe(disposition);
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
});
