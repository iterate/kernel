import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { startDaemon } from "./daemon.ts";
import { readHost } from "./host.ts";
import { connectDaemon } from "./node.ts";

const options = {
  minds: {
    work: { address: "iterate.work.example", configHome: "/one" },
    home: { address: "iterate.home.example", configHome: "/two" },
  },
  defaultMind: "work",
};

test("the manifest is an offline allowlist, with no shell or implicit fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const file = join(dir, "host.json");
  const parse = (extra: object) => {
    writeFileSync(file, JSON.stringify({ ...options, ...extra }));
    return readHost(file);
  };
  try {
    const provider = { provide: "/local dir/bridge.mjs", name: "bridge", mind: "home", context: "/test" };
    const host = parse({ services: { a: provider, b: { ...provider, context: "/" } } });
    expect(host.computers).toEqual(new Set(host.stores.keys()));
    const privateHome = parse({
      minds: { ...options.minds, home: { ...options.minds.home, announceComputer: false } },
    });
    expect(privateHome.computers).toEqual(new Set([host.mind]));
    expect(host.stores.get(host.resolve("home"))).toBe("/two/iterate");
    expect(host.resolve("https://iterate.work.example/")).toBe(host.mind);
    expect(host.stores.get(host.mind)).toBe("/one/iterate");
    expect(host.services.a!.argv.slice(-4)).toEqual([
      provider.provide,
      host.resolve("home"),
      "/test",
      "bridge",
    ]);
    expect(() => host.resolve("iterate.other.example")).toThrow();
    expect(() => parse({ services: { a: provider, b: provider } })).toThrow();
    expect(() => parse({ services: { a: { ...provider, mind: "unknown" } } })).toThrow();
    expect(() => parse({ services: { a: { argv: ["x"], shell: true } } })).toThrow();
    expect(() => parse({ jobs: { "a/../b": { argv: ["x"] } } })).toThrow();
    expect(() => parse({ jobs: { a: { argv: ["x"], every: "0s" } } })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("simultaneous starts elect one owner even offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const file = join(dir, "daemon.json");
  const start = () =>
    startDaemon({
      file,
      version: "test",
      mind: "iterate.test.example",
      addressOf: (v) => v,
      connect: async () => {
        throw new Error("offline");
      },
      log() {},
    });
  const attempts = await Promise.allSettled([start(), start()]);
  try {
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    using daemon = await connectDaemon({ file });
    expect((await daemon.status()).minds[0]?.state).toBe("reconnecting");
  } finally {
    for (const a of attempts) if (a.status === "fulfilled") a.value.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
