import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  boundaryMisses,
  deployConfigOf,
  earlierDeployOf,
  formatMindConfigForStdout,
  mindConfigIn,
  withGadgetStorage,
} from "./deploy.ts";

const accountId = "a".repeat(32);
const mindId = "b".repeat(64);
const domain = "example.com";
const stageName = "example-com";
const base = {
  mindId,
  topology: "full-cloudflare" as const,
  ownerEmails: ["owner@example.org"],
  controlPlaneHostname: "iterate.example.com",
};
const config = {
  ...base,
  alchemy: { stageName },
  cloudflare: { accountId, zones: [domain], containerImage: "preserve" },
  savedField: ["preserve"],
};
const settings = (saved: object) => ({
  bindings: Object.entries({
    ITERATE: { ...base, zones: [domain] },
    DEPLOY_CONFIG: saved,
  }).map(([name, value]) => ({ name, type: "plain_text", text: JSON.stringify(value) })),
});
const reload = (saved: object) => ({ ...mindConfigIn(settings(saved))!, stageName });
const pins = ["/devices", "/devices/phone", "/devices/phone/log/deep"];

function inventoryFile() {
  const dir = mkdtempSync(join(tmpdir(), "iterate-inventory-"));
  const file = join(dir, "storage.json");
  return {
    save(value: unknown) {
      writeFileSync(file, JSON.stringify(value));
      return file;
    },
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a reviewed first import survives reload, plan and redeploy without replacing other settings", () => {
  using artifact = inventoryFile();
  for (const paths of [[], pins]) {
    const gadgetStorage = { mindId, paths };
    const file = artifact.save(gadgetStorage);
    const original = reload(config);
    const imported = withGadgetStorage(original, undefined, file);
    expect(original.deployConfig).not.toHaveProperty("gadgetStorage");
    let next = deployConfigOf({ accountId, domain, deployed: imported });
    for (let i = 0; i < 3; i++) {
      expect(next).toMatchObject({ ...config, gadgetStorage });
      expect(boundaryMisses(settings(next), next)).toBeNull();
      expect(formatMindConfigForStdout(next)).not.toContain("/devices");
      const deployed = reload(next);
      expect(() => withGadgetStorage(deployed, undefined, file)).toThrow(/already pinned/);
      expect(withGadgetStorage(undefined, deployed)).toEqual(deployed);
      next = deployConfigOf({
        accountId,
        domain,
        deployed: withGadgetStorage(deployed, undefined),
        traceSampling: "0.5",
      });
    }
  }
});

test("only an identified, deployed and unpinned hosted mind may import a matching inventory", () => {
  using artifact = inventoryFile();
  const active = reload(config);
  const file = artifact.save({ mindId, paths: pins });
  expect(withGadgetStorage(undefined, undefined)).toBeUndefined();
  expect(() => withGadgetStorage(active, undefined)).toThrow(/inventory/);
  expect(() => withGadgetStorage(undefined, undefined, file)).toThrow();
  expect(() => withGadgetStorage(undefined, active, file)).toThrow();
  expect(() =>
    withGadgetStorage(
      { ...active, topology: "external-mind-connects-into-cloudflare-boundary" },
      undefined,
      file,
    ),
  ).toThrow();
  expect(() =>
    withGadgetStorage(reload({ ...config, mindId: "d".repeat(64) }), undefined, file),
  ).toThrow();
  expect(() => withGadgetStorage({ ...active, stageName: "other" }, undefined, file)).toThrow();
  for (const bad of [
    { mindId: "d".repeat(64), paths: [] },
    { mindId, paths: [...pins, pins[0]] },
    { mindId, paths: ["/gadgets/live/new"] },
    { mindId, paths: [], complete: true },
    null,
  ]) {
    expect(() => withGadgetStorage(active, undefined, artifact.save(bad))).toThrow();
    const invalid = reload({ ...config, gadgetStorage: bad });
    expect(() => withGadgetStorage(invalid, undefined)).toThrow();
    expect(() => withGadgetStorage(invalid, undefined, file)).toThrow(/already pinned/);
  }
});

test("a missing state store cannot turn a surviving Worker into a fresh mind", async () => {
  const discover = (present?: string) =>
    earlierDeployOf(
      async (method, path) => {
        expect(method).toBe("GET");
        const found = present && path.endsWith("-" + present + "/settings");
        return { status: found ? 200 : 404, result: {}, total: 0, error: "" };
      },
      accountId,
      stageName,
      { domain, uses: [] },
      "",
    );
  expect(await discover()).toBeUndefined();
  for (const worker of ["mind", "auth", "secrets", "telemetry"])
    await expect(discover(worker)).rejects.toThrow(/no state store/);
  expect(await discover("state")).toEqual({ leftover: "iterate-example-com-state" });
});
