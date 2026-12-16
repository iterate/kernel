import { signClaims } from "core-itx";
import { afterEach, expect, test, vi } from "vitest";
import { serveMindFileRequest, signedFileUrl } from "./file-urls.ts";

const upload = { controlPlaneHostname: "iterate.example.org", secret: "local test fixture", method: "PUT", key: "record/slot" } as const;
const SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

type Entry = {
  bytes: Uint8Array;
  contentType: string;
  contentDisposition?: string;
  customMetadata?: Record<string, string>;
  etag: string;
  version: string;
};

afterEach(() => vi.unstubAllGlobals());

function memoryBucket() {
  const store = new Map<string, Entry>();
  let nextVersion = 0;
  const put = vi.fn(
    async (
      key: string,
      value: BodyInit | null,
      options?: {
        httpMetadata?: { contentType?: string; contentDisposition?: string };
        customMetadata?: Record<string, string>;
        onlyIf?: { etagDoesNotMatch?: string };
      },
    ) => {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && store.has(key)) return null;
      const bytes = value === null ? new Uint8Array(0) : new Uint8Array(await new Response(value).arrayBuffer());
      const id = ++nextVersion;
      const entry: Entry = {
        bytes,
        contentType: options?.httpMetadata?.contentType || "application/octet-stream",
        contentDisposition: options?.httpMetadata?.contentDisposition,
        customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
        etag: `etag-${id}`,
        version: `v-${id}`,
      };
      store.set(key, entry);
      return {
        key,
        version: entry.version,
        size: bytes.byteLength,
        etag: entry.etag,
        httpMetadata: {
          contentType: entry.contentType,
          ...(entry.contentDisposition ? { contentDisposition: entry.contentDisposition } : {}),
        },
        customMetadata: entry.customMetadata ?? {},
      };
    },
  );
  const head = vi.fn(async (key: string) => {
    const entry = store.get(key);
    if (!entry) return null;
    return {
      key,
      version: entry.version,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      httpMetadata: {
        contentType: entry.contentType,
        ...(entry.contentDisposition ? { contentDisposition: entry.contentDisposition } : {}),
      },
      customMetadata: entry.customMetadata ?? {},
    };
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
  return { store, put, head, get, asBucket: () => ({ put, head, get }) as unknown as R2Bucket };
}

type RecordUpload = Parameters<typeof serveMindFileRequest>[0]["recordUpload"];

const serve = (
  request: Request,
  bucket = memoryBucket(),
  recordUpload: RecordUpload = vi.fn(async () => {}),
) => serveMindFileRequest({ request, secret: upload.secret, bucket: bucket.asBucket(), recordUpload });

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
  { key: upload.key, recordOn: "/gadgets/live/desk", contentType: "image/png", size: 5, text: "hello", makeBody: () => new TextEncoder().encode("hello"), replayBody: new TextEncoder().encode("overwrite"), replayStatus: 409, replayCalls: 1 },
  { key: "empty/stream", recordOn: "/", contentType: "application/octet-stream", size: 0, text: "", makeBody: () => new ReadableStream<Uint8Array>({ start(c) { c.close(); } }), replayBody: null, replayStatus: 412, replayCalls: 2 },
])("createOnly PUT streams $size-byte body via FixedLengthStream, returns CORS receipt, and handles replay with $replayStatus", async ({ key, recordOn, contentType, size, text, makeBody, replayBody, replayStatus, replayCalls }) => {
  const lengths = stubFixedLengthStream();
  const bucket = memoryBucket();
  const recordUpload = vi.fn(async () => {});
  const { url } = await signedFileUrl({ ...upload, key, createOnly: true, recordOn });
  const expectedKey = `itx/file-set:${JSON.stringify([key, "v-1"])}`;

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
  expect(bucket.put).toHaveBeenCalledWith(key, expect.any(ReadableStream), {
    httpMetadata: { contentType },
    customMetadata: { "iterate-create-only-record-on": recordOn },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  expect(recordUpload).toHaveBeenCalledExactlyOnceWith({ path: "/" + key, size, contentType, etag: "etag-1" }, recordOn, expectedKey);

  const replay = await serve(
    new Request(url, { method: "PUT", headers: { origin: "https://shell.example.org", "content-type": contentType, "content-length": String(replayBody?.byteLength ?? 0) }, body: replayBody }),
    bucket,
    recordUpload,
  );
  expect(replay.status).toBe(replayStatus);
  expect(replay.headers.get("access-control-allow-origin")).toBe("*");
  expect(replay.headers.get("access-control-allow-credentials")).toBeNull();
  expect(recordUpload).toHaveBeenCalledTimes(replayCalls);
  expect(new TextDecoder().decode(bucket.store.get(key)?.bytes)).toBe(text);
});

test("createOnly retry recovers exact file-set after rejected receipt and only returns 412 after recovery succeeds", async () => {
  const bucket = memoryBucket();
  const recordOn = "/gadgets/live/desk";
  const { url } = await signedFileUrl({ ...upload, createOnly: true, recordOn });
  const expectedKey = `itx/file-set:${JSON.stringify([upload.key, "v-1"])}`;
  const expectedReceipt = { path: "/" + upload.key, size: 5, contentType: "image/png", etag: "etag-1" };
  const makeRetry = () =>
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": "5" },
      body: new TextEncoder().encode("hello"),
    });

  const recordUpload = vi
    .fn<RecordUpload>()
    .mockRejectedValueOnce(new Error("receipt append failed"))
    .mockRejectedValueOnce(new Error("still unavailable"))
    .mockResolvedValueOnce(undefined);

  await expect(serve(makeRetry(), bucket, recordUpload)).rejects.toThrow("receipt append failed");
  await expect(serve(makeRetry(), bucket, recordUpload)).rejects.toThrow("still unavailable");

  const recovered = await serve(makeRetry(), bucket, recordUpload);
  expect(recovered.status).toBe(412);
  expect(recovered.headers.get("access-control-allow-origin")).toBe("*");
  expect(recordUpload).toHaveBeenCalledTimes(3);
  for (const call of recordUpload.mock.calls) {
    expect(call).toEqual([expectedReceipt, recordOn, expectedKey]);
  }
});

test("createOnly lost response and duplicate retries stay idempotent on the same file-set", async () => {
  const bucket = memoryBucket();
  const recordOn = "/gadgets/live/desk";
  const { url } = await signedFileUrl({ ...upload, createOnly: true, recordOn });
  const committed = new Map<string, { file: unknown; context: string }>();
  const recordUpload = vi.fn<RecordUpload>(async (file, context, idempotencyKey) => {
    const key = `${context}:${idempotencyKey ?? ""}`;
    if (!committed.has(key)) committed.set(key, { file, context });
  });
  const makeReq = () =>
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": "5" },
      body: new TextEncoder().encode("hello"),
    });

  const first = await serve(makeReq(), bucket, recordUpload);
  expect(first.status).toBe(200);
  const lostRetry = await serve(makeReq(), bucket, recordUpload);
  const duplicateRetry = await serve(makeReq(), bucket, recordUpload);
  expect(lostRetry.status).toBe(412);
  expect(duplicateRetry.status).toBe(412);
  expect(recordUpload).toHaveBeenCalledTimes(3);
  expect(committed.size).toBe(1);
  expect(recordUpload.mock.calls[0]?.[2]).toBe(recordUpload.mock.calls[1]?.[2]);
  expect(recordUpload.mock.calls[1]?.[2]).toBe(recordUpload.mock.calls[2]?.[2]);
});

test("createOnly retry rejects unrelated, mismatched, or missing objects with 409 without recording", async () => {
  const recordOn = "/gadgets/live/desk";
  const { url } = await signedFileUrl({ ...upload, createOnly: true, recordOn });
  const makeReq = (headers: Record<string, string>, body: BodyInit | null = new TextEncoder().encode("hello")) =>
    new Request(url, { method: "PUT", headers, body });

  // Unrelated object (no createOnly marker, e.g. ordinary PUT or r2.put)
  const unrelatedBucket = memoryBucket();
  unrelatedBucket.store.set(upload.key, {
    bytes: new TextEncoder().encode("hello"),
    contentType: "image/png",
    etag: "etag-unrelated",
    version: "v-unrelated",
  });
  const unrelatedRecord = vi.fn(async () => {});
  const unrelatedRes = await serve(makeReq({ "content-type": "image/png", "content-length": "5" }), unrelatedBucket, unrelatedRecord);
  expect(unrelatedRes.status).toBe(409);
  expect(unrelatedRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(unrelatedRecord).not.toHaveBeenCalled();

  // Different signed recordOn destination
  const otherDestBucket = memoryBucket();
  const otherDestUrl = (await signedFileUrl({ ...upload, createOnly: true, recordOn: "/gadgets/live/other" })).url;
  await serve(
    new Request(otherDestUrl, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": "5" },
      body: new TextEncoder().encode("hello"),
    }),
    otherDestBucket,
  );
  const otherDestRecord = vi.fn(async () => {});
  const otherDestRes = await serve(makeReq({ "content-type": "image/png", "content-length": "5" }), otherDestBucket, otherDestRecord);
  expect(otherDestRes.status).toBe(409);
  expect(otherDestRecord).not.toHaveBeenCalled();

  // Mismatched content-type, mismatched content-length, and missing content-length with body
  const mismatchBucket = memoryBucket();
  await serve(makeReq({ "content-type": "image/png", "content-length": "5" }), mismatchBucket);
  const mismatchRecord = vi.fn(async () => {});
  for (const req of [
    makeReq({ "content-type": "image/jpeg", "content-length": "5" }),
    makeReq({ "content-type": "image/png", "content-length": "6" }, new TextEncoder().encode("hello!")),
    makeReq({ "content-type": "image/png" }),
  ]) {
    const res = await serve(req, mismatchBucket, mismatchRecord);
    expect(res.status).toBe(409);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  }
  expect(mismatchRecord).not.toHaveBeenCalled();

  // Concurrent delete between conditional put and head
  const vanishedBucket = memoryBucket();
  vanishedBucket.put.mockResolvedValueOnce(null);
  const vanishedRecord = vi.fn(async () => {});
  const vanishedRes = await serve(makeReq({ "content-type": "image/png", "content-length": "5" }), vanishedBucket, vanishedRecord);
  expect(vanishedRes.status).toBe(409);
  expect(vanishedRecord).not.toHaveBeenCalled();
});

test("createOnly delete and recreate uses a new version idempotencyKey and recovers the new object", async () => {
  const bucket = memoryBucket();
  const recordOn = "/gadgets/live/desk";
  const { url } = await signedFileUrl({ ...upload, createOnly: true, recordOn });
  const recordUpload = vi.fn<RecordUpload>(async () => {});

  const first = await serve(
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "text/plain", "content-length": "5" },
      body: new TextEncoder().encode("first"),
    }),
    bucket,
    recordUpload,
  );
  expect(first.status).toBe(200);
  expect(recordUpload).toHaveBeenLastCalledWith(
    { path: "/" + upload.key, size: 5, contentType: "text/plain", etag: "etag-1" },
    recordOn,
    `itx/file-set:${JSON.stringify([upload.key, "v-1"])}`,
  );

  bucket.store.delete(upload.key);

  recordUpload.mockRejectedValueOnce(new Error("transient"));
  const makeSecond = () =>
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": "9" },
      body: new TextEncoder().encode("recreated"),
    });
  await expect(serve(makeSecond(), bucket, recordUpload)).rejects.toThrow("transient");

  const recovered = await serve(makeSecond(), bucket, recordUpload);
  expect(recovered.status).toBe(412);
  expect(recordUpload).toHaveBeenLastCalledWith(
    { path: "/" + upload.key, size: 9, contentType: "image/png", etag: "etag-2" },
    recordOn,
    `itx/file-set:${JSON.stringify([upload.key, "v-2"])}`,
  );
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
    version: "v-get",
  });
  const { url } = await signedFileUrl({ ...upload, method: "GET" });
  const res = await serve(new Request(url, { method: "GET" }), bucket);
  expect(res.status).toBe(200);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
  expect(res.headers.get("content-disposition")).toBe(disposition);
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
});
