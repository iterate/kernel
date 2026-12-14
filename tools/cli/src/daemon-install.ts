// Install the release that was invoked. No shell, package manager, or sign-in at login.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { writePrivateFile } from "./config.ts";

const LABEL = "com.jonas.iterate";
const UNIT = "iterate.service";
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const quote = (s: string) => JSON.stringify(s.replaceAll("%", "%%"));

function plist(command: string[], xdg?: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${command.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ExitTimeOut</key><integer>20</integer>
  ${xdg ? `<key>EnvironmentVariables</key><dict><key>XDG_CONFIG_HOME</key><string>${xml(xdg)}</string></dict>` : ""}
</dict></plist>
`;
}

function unit(command: string[], xdg?: string) {
  return `[Unit]
Description=Iterate daemon

[Service]
ExecStart=${command.map((arg) => quote(arg.replaceAll("$", () => "$$"))).join(" ")}
${xdg ? "Environment=" + quote("XDG_CONFIG_HOME=" + xdg) : ""}
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=default.target
`;
}

const run = (command: string, args: string[]) => {
  execFileSync(command, args, { stdio: ["ignore", "ignore", "pipe"] });
};

type Options = {
  platform?: NodeJS.Platform;
  home?: string;
  xdg?: string;
  command?: string[];
  exec?: typeof run;
};

async function manage(
  install: boolean,
  {
    platform = process.platform,
    home = homedir(),
    xdg = process.env.XDG_CONFIG_HOME,
    exec = run,
    command = install ? [process.execPath, realpathSync(process.argv[1]!)] : [],
  }: Options,
) {
  if (platform !== "darwin" && platform !== "linux") throw new Error("Requires macOS or Linux");
  for (const path of [...command, ...(xdg ? [xdg] : [])]) {
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) throw new Error("Expected an absolute path");
  }
  if (
    command.some((p) =>
      /\/(_npx|_cacache|pnpm\/dlx|dlx-[^/]+)\/|^\/(private\/)?(tmp|var\/(tmp|folders))\//.test(p),
    )
  )
    throw new Error("Install a fixed iterate release before installing the daemon");
  const mac = platform === "darwin";
  const path = mac
    ? join(home, "Library", "LaunchAgents", LABEL + ".plist")
    : join(home, ".config", "systemd", "user", UNIT);
  if (install) writePrivateFile(path, (mac ? plist : unit)([...command, "daemon", "run"], xdg));
  else if (!existsSync(path)) return { path, installed: false };

  if (mac) {
    const domain = "gui/" + process.getuid!();
    try {
      exec("launchctl", ["bootout", domain + "/" + LABEL]);
    } catch (error) {
      if (!/not find (specified )?service|no such process/i.test(String(error))) throw error;
    }
    if (install) {
      exec("launchctl", ["enable", domain + "/" + LABEL]);
      // A bootout can return while the previous instance is still draining children.
      for (let retry = 0; ; retry++) {
        try {
          exec("launchctl", ["bootstrap", domain, path]);
          break;
        } catch (error) {
          if (retry >= 20 || !/Input\/output error|already loaded/i.test(String(error))) throw error;
          await sleep(500);
        }
      }
    } else rmSync(path);
  } else {
    const ctl = (...args: string[]) => exec("systemctl", ["--user", ...args]);
    if (!install) {
      ctl("disable", "--now", UNIT);
      rmSync(path);
    }
    ctl("daemon-reload");
    if (install) {
      ctl("enable", UNIT);
      ctl("restart", UNIT);
    }
  }
  return { path, installed: install };
}

export const installDaemon = (options: Options = {}) => manage(true, options);
export const uninstallDaemon = (options: Options = {}) => manage(false, options);
