// r2.test.ts — which log a signed upload's link may name (`presign`'s `recordOn`).
import { verifyClaims } from "core-itx";
import { expect, test } from "vitest";
import { r2Root } from "./r2.ts";

test("a link from / names any context's log, and none means /", async () => {
  expect(await recordOnOf("/", undefined)).toBeUndefined();
  expect(await recordOnOf("/", "/")).toBeUndefined();
  expect(await recordOnOf("/", "/devices/a.mac")).toBe("/devices/a.mac");
  expect(await recordOnOf("/", "devices/a.mac/")).toBe("/devices/a.mac");
});

test("a link from another context names its own log or one beneath it, and no other", async () => {
  expect(await recordOnOf("/agents/a", "/agents/a")).toBe("/agents/a");
  expect(await recordOnOf("/agents/a", "files")).toBe("/agents/a/files");
  for (const other of ["/", "/agents", "/agents/ab", "/agents/b", "../b"])
    await expect(recordOnOf("/agents/a", other)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

const secret = "a-test-signing-secret";

/** The `recordOn` that a link signed for a caller from `origin` carries. */
async function recordOnOf(origin: string, recordOn: string | undefined) {
  const r2 = r2Root(
    // the two fields `presign` reads; the caller came through a rule of `origin` to the root's r2
    { path: "/", caller: () => ({ path: origin }) } as unknown as Parameters<typeof r2Root>[0],
    {} as R2Bucket,
    { controlPlaneHostname: "iterate.mind.example", secret: async () => secret },
  );
  const { url } = await r2.presign({ key: "a/b.bin", method: "PUT", recordOn });
  const claims = await verifyClaims(new URL(url).searchParams.get("token")!, secret);
  return (claims as { recordOn?: string }).recordOn;
}
