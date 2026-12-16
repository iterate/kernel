import { signClaims } from "core-itx";
import { expect, test, vi } from "vitest";
import { serveMindFileRequest, signedFileUrl } from "./file-urls.ts";

const upload = {
  controlPlaneHostname: "iterate.example.org",
  secret: "local test fixture",
  method: "PUT",
  key: "record/slot",
} as const;

function put(url: string) {
  const bucket = { put: vi.fn(async () => ({ size: 0, etag: "sample" })) };
  const recordUpload = vi.fn(async () => {});
  const response = serveMindFileRequest({
    request: new Request(url, { method: upload.method }),
    secret: upload.secret,
    bucket: bucket as unknown as R2Bucket,
    recordUpload,
  });
  return { bucket, recordUpload, response };
}

const retired = "/devices/desk";

test("never issue a PUT for a retired context", async () => {
  await expect(signedFileUrl({ ...upload, recordOn: retired })).rejects.toMatchObject({
    code: "INVALID_CONTEXT",
  });
});

test("an earlier PUT with a retired destination stores no bytes", async () => {
  const token = await signClaims({
    kind: "file-url",
    key: upload.key,
    method: upload.method,
    recordOn: retired,
    exp: Math.floor(Date.now() / 1000) + 60,
  }, upload.secret);
  const attempt = put("https://iterate.example.org/api/files/" + upload.key + "?token=" + token);
  expect((await attempt.response).status).toBe(400);
  expect(attempt.bucket.put).not.toHaveBeenCalled();
  expect(attempt.recordUpload).not.toHaveBeenCalled();
});

test.each(["/", "/gadgets/live/desk"])("a valid upload records once on %s", async (recordOn) => {
  const { url } = await signedFileUrl({ ...upload, recordOn });
  const { bucket, recordUpload, response } = put(url);
  expect((await response).status).toBe(200);
  expect(bucket.put).toHaveBeenCalledTimes(1);
  expect(recordUpload).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: "/" + upload.key, size: 0 }), recordOn,
  );
});
