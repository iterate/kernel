import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { installDaemon, uninstallDaemon } from "./daemon-install.ts";

test.each(["darwin", "linux"] as const)("install, upgrade, remove on %s", async (platform) => {
  const home = mkdtempSync(join(tmpdir(), "iterate-manager-"));
  const xdg = join(home, "config & docs");
  const calls: string[][] = [];
  const exec = (tool: string, args: string[]) => {
    calls.push([tool, ...args]);
    if (args[0] === "bootout" && calls.length === 1)
      throw new Error("Boot-out failed: 113: Could not find specified service");
  };
  const options = { home, platform, xdg, exec, command: ["/usr/bin/node", "/opt/v1/iterate"] };
  try {
    const { path } = await installDaemon(options);
    writeFileSync(join(home, "keep"), "state");
    const entry = "/opt/v2 & <x>/100% $HOME/iterate";
    await installDaemon({ ...options, command: ["/usr/bin/node", entry] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const unit = readFileSync(path, "utf8");
    expect(unit).not.toContain("/v1/");
    if (platform === "darwin") {
      expect(unit).toContain("v2 &amp; &lt;x&gt;");
      expect(unit).toContain("Aqua");
      if (process.platform === "darwin") execFileSync("/usr/bin/plutil", ["-lint", path]);
      expect(calls.at(-1)).toEqual(["launchctl", "bootstrap", expect.stringMatching(/^gui\//), path]);
    } else {
      expect(unit).toContain("100%% $$HOME");
      expect(unit).toContain("Restart=always");
      expect(unit).toContain("KillMode=mixed");
      expect(calls.at(-1)).toEqual(["systemctl", "--user", "restart", "iterate.service"]);
    }
    await uninstallDaemon(options);
    await uninstallDaemon(options);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(home, "keep"), "utf8")).toBe("state");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(["relative", "/tmp/iterate", "/home/me/.npm/_npx/1/bin/iterate", "/opt/cli\ntext"])(
  "refuse unstable or unsafe path %s",
  async (entry) => {
    await expect(
      installDaemon({
        command: ["/opt/node", entry],
        exec() {
          throw new Error("unexpected execution");
        },
      }),
    ).rejects.toThrow(/fixed iterate|absolute path/);
  },
);
