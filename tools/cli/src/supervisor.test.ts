import * as v from "valibot";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { appendLog, Job, parseDuration, readRotatedLog, Service, Supervisor } from "./supervisor.ts";

const NODE = process.execPath;
const tempDirs: string[] = [];
const supervisors: Supervisor[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "iterate-supervisor-"));
  tempDirs.push(dir);
  return dir;
}

function track(sup: Supervisor): Supervisor {
  supervisors.push(sup);
  return sup;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const LONG_RUNNING_ARGV = [NODE, "-e", "setInterval(() => {}, 1000)"];

afterEach(async () => {
  while (supervisors.length > 0) {
    await supervisors.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("schemas and validation", () => {
  test("validates Service, Job, and durations", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("2m")).toBe(120_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("1d")).toBe(86_400_000);
    expect(parseDuration("0s")).toBeNull();
    expect(parseDuration("-5s")).toBeNull();
    expect(parseDuration("2w")).toBeNull();
    expect(parseDuration("")).toBeNull();

    expect(v.parse(Service, { argv: [NODE, "-v"] })).toEqual({ argv: [NODE, "-v"] });
    expect(v.safeParse(Service, { argv: [] }).success).toBe(false);
    expect(v.safeParse(Service, { argv: [""] }).success).toBe(false);

    const parsedJob = v.parse(Job, {
      argv: [NODE, "-v"],
      env: { FOO: "bar" },
      every: "2m",
      onWake: true,
      onStart: false,
      scheduleFromResult: true,
      timeout: "30s",
    });
    expect(parsedJob.every).toBe("2m");
    expect(v.safeParse(Job, { argv: [NODE], every: "0m" }).success).toBe(false);
    expect(v.safeParse(Job, { argv: [NODE], timeout: "bad" }).success).toBe(false);
  });

  test("rejects unsafe names and duplicate service/job names without disturbing running state", async () => {
    const dir = makeStateDir();
    const sup = track(new Supervisor(dir));
    await sup.apply({ keep: { argv: LONG_RUNNING_ARGV } }, {});
    const pid = sup.status().services.keep!.pid!;

    await expect(sup.apply({ "../escape": { argv: LONG_RUNNING_ARGV } }, {})).rejects.toThrow(/Invalid name/);
    await expect(sup.apply({ "a/b": { argv: LONG_RUNNING_ARGV } }, {})).rejects.toThrow(/Invalid name/);
    await expect(
      sup.apply({ same: { argv: LONG_RUNNING_ARGV } }, { same: { argv: [NODE, "-v"] } }),
    ).rejects.toThrow(/both a service and a job/);

    // Original service stayed alive untouched.
    expect(sup.status().services.keep!.pid).toBe(pid);
    expect(isPidAlive(pid)).toBe(true);
  });
});

describe("argv execution and services", () => {
  test("passes local argv literally with no shell interpolation and passes env", async () => {
    const dir = makeStateDir();
    const sup = track(new Supervisor(dir));
    const literal = "; echo SHOULD_NOT_RUN && $(id)";
    await sup.apply(
      {},
      {
        check: {
          argv: [
            NODE,
            "-e",
            "console.log(JSON.stringify({ arg: process.argv[1], env: process.env.TEST_VAR }))",
            literal,
          ],
          env: { TEST_VAR: "trusted-value" },
        },
      },
    );

    const res = await sup.runJob("check");
    expect(res.ok).toBe(true);
    const log = readFileSync(join(dir, "check.log"), "utf8").trim();
    expect(JSON.parse(log)).toEqual({ arg: literal, env: "trusted-value" });
  });

  test("services do not use result schedules even if stdout prints {nextAt}", async () => {
    const dir = makeStateDir();
    const sup = track(new Supervisor(dir, { backoffBaseMs: 5_000 }));
    await sup.apply(
      {
        svc: {
          argv: [
            NODE,
            "-e",
            `console.log(JSON.stringify({ nextAt: ${JSON.stringify(new Date(Date.now() + 60_000).toISOString())} }))`,
          ],
        },
      },
      {},
    );

    await vi.waitFor(() => {
      expect(sup.status().services.svc!.lastExitCode).toBe(0);
    });
    expect(existsSync(join(dir, "schedules.json"))).toBe(false);
  });

  test("diff reload preserves unchanged services, reloads changed, stops removed, and restart replaces pid", async () => {
    const dir = makeStateDir();
    const sup = track(new Supervisor(dir, { termGraceMs: 200 }));

    await sup.apply(
      {
        alpha: { argv: LONG_RUNNING_ARGV, env: { VER: "1" } },
        beta: { argv: LONG_RUNNING_ARGV, env: { VER: "1" } },
      },
      {},
    );

    const st1 = sup.status();
    expect(JSON.parse(JSON.stringify(st1))).toEqual(st1);
    const alphaPid1 = st1.services.alpha!.pid!;
    const betaPid1 = st1.services.beta!.pid!;
    expect(alphaPid1).toBeGreaterThan(0);
    expect(betaPid1).toBeGreaterThan(0);

    // Keep alpha unchanged, change beta env, add gamma.
    await sup.apply(
      {
        alpha: { argv: LONG_RUNNING_ARGV, env: { VER: "1" } },
        beta: { argv: LONG_RUNNING_ARGV, env: { VER: "2" } },
        gamma: { argv: LONG_RUNNING_ARGV },
      },
      {},
    );

    const st2 = sup.status();
    expect(st2.services.alpha!.pid).toBe(alphaPid1);
    expect(st2.services.beta!.pid).not.toBe(betaPid1);
    expect(isPidAlive(betaPid1)).toBe(false);
    const gammaPid = st2.services.gamma!.pid!;
    expect(gammaPid).toBeGreaterThan(0);

    // Remove gamma.
    await sup.apply(
      {
        alpha: { argv: LONG_RUNNING_ARGV, env: { VER: "1" } },
        beta: { argv: LONG_RUNNING_ARGV, env: { VER: "2" } },
      },
      {},
    );
    expect(sup.status().services.gamma).toBeUndefined();
    expect(isPidAlive(gammaPid)).toBe(false);

    // Explicit restart replaces alpha's PID.
    await sup.restart("alpha");
    const st3 = sup.status();
    expect(st3.services.alpha!.pid).not.toBe(alphaPid1);
    expect(st3.services.alpha!.restarts).toBe(1);
    expect(isPidAlive(alphaPid1)).toBe(false);
    await expect(sup.restart("missing")).rejects.toThrow(/Unknown service/);
  });

  test("graceful SIGTERM then SIGKILL for stubborn processes", async () => {
    const dir = makeStateDir();
    const gracefulMarker = join(dir, "graceful.txt");
    const sup = track(new Supervisor(dir, { termGraceMs: 120 }));

    await sup.apply(
      {
        graceful: {
          argv: [
            NODE,
            "-e",
            `const fs = require("node:fs");
             process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(gracefulMarker)}, "handled"); process.exit(0); });
             console.log("ready");
             setInterval(() => {}, 1000);`,
          ],
        },
        stubborn: {
          argv: [
            NODE,
            "-e",
            `process.on("SIGTERM", () => {});
             console.log("ready");
             setInterval(() => {}, 1000);`,
          ],
        },
      },
      {},
    );

    // Wait for both processes to register signal handlers.
    await vi.waitFor(() => {
      expect(readFileSync(join(dir, "graceful.log"), "utf8")).toContain("ready");
      expect(readFileSync(join(dir, "stubborn.log"), "utf8")).toContain("ready");
    });

    const stubbornPid = sup.status().services.stubborn!.pid!;
    await sup.close();

    expect(readFileSync(gracefulMarker, "utf8")).toBe("handled");
    expect(isPidAlive(stubbornPid)).toBe(false);
    expect(sup.status().services.stubborn!.lastSignal).toBe("SIGKILL");
  });

  test("bounded restart backoff on crash-looping service", async () => {
    const dir = makeStateDir();
    const stampsFile = join(dir, "stamps.txt");
    const sup = track(new Supervisor(dir, { backoffBaseMs: 30, backoffMaxMs: 90, stableMs: 60_000 }));

    await sup.apply(
      {
        crasher: {
          argv: [
            NODE,
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(stampsFile)}, Date.now() + "\\n"); process.exit(1);`,
          ],
        },
      },
      {},
    );

    await vi.waitFor(
      () => {
        expect(sup.status().services.crasher!.consecutiveFailures).toBeGreaterThanOrEqual(4);
      },
      { timeout: 3_000 },
    );

    const st = sup.status().services.crasher!;
    expect(st.restarts).toBeGreaterThanOrEqual(3);
    // Backoff delay must stay bounded by backoffMaxMs (90ms + scheduling slack).
    if (st.nextAt && st.lastExitAt) {
      const scheduledDelay = Date.parse(st.nextAt) - Date.parse(st.lastExitAt);
      expect(scheduledDelay).toBeLessThanOrEqual(110);
      expect(scheduledDelay).toBeGreaterThanOrEqual(60);
    }
  });
});

describe("jobs: single-flight, wake coalescing, timeouts, and dynamic schedules", () => {
  test("single-flight job coalesces concurrent runJob calls and preserves onStart across unchanged reload", async () => {
    const dir = makeStateDir();
    const countFile = join(dir, "count.txt");
    const sup = track(new Supervisor(dir));

    await sup.apply(
      {},
      {
        once: {
          argv: [NODE, "-e", `require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`],
          onStart: true,
        },
        slow: {
          argv: [
            NODE,
            "-e",
            `setTimeout(() => { require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "s"); }, 120);`,
          ],
        },
      },
    );

    await vi.waitFor(() => {
      expect(sup.status().jobs.once!.runs).toBe(1);
      expect(sup.status().jobs.once!.running).toBe(false);
    });

    // Unchanged apply must not re-run onStart.
    await sup.apply(
      {},
      {
        once: {
          argv: [NODE, "-e", `require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "x");`],
          onStart: true,
        },
        slow: {
          argv: [
            NODE,
            "-e",
            `setTimeout(() => { require("node:fs").appendFileSync(${JSON.stringify(countFile)}, "s"); }, 120);`,
          ],
        },
      },
    );
    expect(sup.status().jobs.once!.runs).toBe(1);

    // Three overlapping manual runs execute a single child process.
    const [r1, r2, r3] = await Promise.all([sup.runJob("slow"), sup.runJob("slow"), sup.runJob("slow")]);
    expect(r1.ok).toBe(true);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(sup.status().jobs.slow!.runs).toBe(1);
    expect(readFileSync(countFile, "utf8")).toBe("xs");
  });

  test("single-flight wake triggers onWake jobs once per burst", async () => {
    const dir = makeStateDir();
    const sup = track(new Supervisor(dir));

    await sup.apply(
      {},
      {
        waker: {
          argv: [NODE, "-e", "setTimeout(() => console.log('woke'), 40)"],
          onWake: true,
        },
      },
    );

    sup.wake();
    sup.wake();
    sup.wake();
    sup.wake();

    await vi.waitFor(() => {
      expect(sup.status().jobs.waker!.runs).toBe(1);
      expect(sup.status().jobs.waker!.running).toBe(false);
    });
  });

  test("timeout stops stubborn job (TERM then KILL) and applies bounded failure backoff", async () => {
    const dir = makeStateDir();
    const sup = track(
      new Supervisor(dir, {
        termGraceMs: 60,
        backoffBaseMs: 40,
        backoffMaxMs: 120,
      }),
    );

    await sup.apply(
      {},
      {
        hang: {
          argv: [NODE, "-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`],
          timeout: "300ms",
        },
        flaky: {
          argv: [NODE, "-e", "process.exit(2)"],
          every: "20ms",
        },
      },
    );

    const res = await sup.runJob("hang");
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.signal).toBe("SIGKILL");
    expect(sup.status().jobs.hang!.lastTimedOut).toBe(true);

    // Flaky periodic job backs off exponentially, capped at backoffMaxMs.
    await vi.waitFor(
      () => {
        expect(sup.status().jobs.flaky!.consecutiveFailures).toBeGreaterThanOrEqual(3);
      },
      { timeout: 3_000 },
    );
    const flaky = sup.status().jobs.flaky!;
    expect(flaky.nextAt).not.toBeNull();
    const delay = Date.parse(flaky.nextAt!) - Date.parse(flaky.lastExitAt!);
    expect(delay).toBeGreaterThanOrEqual(40);
    expect(delay).toBeLessThanOrEqual(140);
  });

  test("persists absolute nextAt atomically incl null disarm, parses final stdout json line, and re-evaluates on startup and wake", async () => {
    const dir = makeStateDir();
    let clock = Date.parse("2026-12-14T14:00:00.000Z");
    const modeFile = join(dir, "mode.txt");

    // Helper script: prints noisy logs, then final JSON line based on modeFile.
    const dynScript = `
      const fs = require("node:fs");
      const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      console.log("working on step 1");
      console.error("diagnostic stderr line");
      if (mode === "disarm") {
        console.log(JSON.stringify({ nextAt: null }));
      } else if (mode === "bad") {
        console.log("not json");
      } else {
        console.log(JSON.stringify({ nextAt: mode }));
      }
    `;
    const dynJob = {
      argv: [NODE, "-e", dynScript],
      scheduleFromResult: true,
    };

    const futureIso = "2026-12-14T14:10:00.000Z";
    writeFileSync(modeFile, futureIso);

    const sup1 = track(new Supervisor(dir, { now: () => clock }));
    await sup1.apply({}, { dyn: dynJob });

    // Run once manually -> persists futureIso atomically.
    const r1 = await sup1.runJob("dyn");
    expect(r1.ok).toBe(true);
    expect(r1.nextAt).toBe(futureIso);
    expect(sup1.status().jobs.dyn!.nextAt).toBe(futureIso);
    expect(sup1.status().jobs.dyn!.disarmed).toBe(false);

    const schedPath = join(dir, "schedules.json");
    expect(JSON.parse(readFileSync(schedPath, "utf8"))).toEqual({ dyn: futureIso });
    expect(statSync(schedPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Invalid stdout does not overwrite persisted nextAt.
    writeFileSync(modeFile, "bad");
    const rBad = await sup1.runJob("dyn");
    expect(rBad.ok).toBe(false);
    expect(JSON.parse(readFileSync(schedPath, "utf8"))).toEqual({ dyn: futureIso });
    await sup1.close();

    // Restart with clock still BEFORE futureIso -> startup arms timer, does not run immediately.
    const sup2 = track(new Supervisor(dir, { now: () => clock }));
    writeFileSync(modeFile, "disarm");
    await sup2.apply({}, { dyn: dynJob });
    expect(sup2.status().jobs.dyn!.runs).toBe(0);
    expect(sup2.status().jobs.dyn!.nextAt).toBe(futureIso);

    // Simulate OS sleep past futureIso, then wake() -> re-evaluates and runs immediately -> disarms with null.
    clock = Date.parse("2026-12-14T14:15:00.000Z");
    sup2.wake();
    await vi.waitFor(() => {
      expect(sup2.status().jobs.dyn!.runs).toBe(1);
      expect(sup2.status().jobs.dyn!.running).toBe(false);
    });
    expect(sup2.status().jobs.dyn!.disarmed).toBe(true);
    expect(sup2.status().jobs.dyn!.nextAt).toBeNull();
    expect(JSON.parse(readFileSync(schedPath, "utf8"))).toEqual({ dyn: null });

    // Further wake() stays disarmed.
    sup2.wake();
    await new Promise((r) => setTimeout(r, 80));
    expect(sup2.status().jobs.dyn!.runs).toBe(1);
    await sup2.close();

    // Fresh startup after null disarm stays disarmed.
    const sup3 = track(new Supervisor(dir, { now: () => clock }));
    await sup3.apply({}, { dyn: dynJob });
    await new Promise((r) => setTimeout(r, 80));
    expect(sup3.status().jobs.dyn!.runs).toBe(0);
    expect(sup3.status().jobs.dyn!.disarmed).toBe(true);
    await sup3.close();

    // Fresh startup with an already-overdue persisted nextAt runs immediately on startup!
    writeFileSync(schedPath, JSON.stringify({ dyn: "2026-12-14T14:05:00.000Z" }), { mode: 0o600 });
    writeFileSync(modeFile, "disarm");
    const sup4 = track(new Supervisor(dir, { now: () => clock }));
    await sup4.apply({}, { dyn: dynJob });
    await vi.waitFor(() => {
      expect(sup4.status().jobs.dyn!.runs).toBe(1);
      expect(sup4.status().jobs.dyn!.running).toBe(false);
    });
    expect(sup4.status().jobs.dyn!.disarmed).toBe(true);
  });

  test("dynamic job fires automatically on real wall-clock nextAt and backs off on overdue failure", async () => {
    const dir = makeStateDir();
    const stateFile = join(dir, "step.txt");
    writeFileSync(stateFile, "0");

    const sup = track(new Supervisor(dir, { backoffBaseMs: 40, backoffMaxMs: 100 }));
    await sup.apply(
      {},
      {
        stepper: {
          argv: [
            NODE,
            "-e",
            `const fs = require("node:fs");
             const n = Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
             fs.writeFileSync(${JSON.stringify(stateFile)}, String(n + 1));
             if (n === 0) {
               console.log(JSON.stringify({ nextAt: new Date(Date.now() + 80).toISOString() }));
             } else if (n === 1) {
               process.exit(1);
             } else {
               console.log(JSON.stringify({ nextAt: null }));
             }`,
          ],
          scheduleFromResult: true,
        },
      },
    );

    const first = await sup.runJob("stepper");
    expect(first.ok).toBe(true);
    expect(first.nextAt).not.toBeNull();

    // Run #2 fires automatically at nextAt (~80ms), fails -> backs off (~40ms) -> Run #3 succeeds & disarms.
    await vi.waitFor(
      () => {
        expect(sup.status().jobs.stepper!.runs).toBe(3);
        expect(sup.status().jobs.stepper!.disarmed).toBe(true);
      },
      { timeout: 3_000 },
    );
    expect(sup.status().jobs.stepper!.consecutiveFailures).toBe(0);
  });
});

describe("private bounded logs and clean shutdown", () => {
  test("creates private 0700 stateDir and 0600 bounded logs keeping newest tail", async () => {
    const dir = makeStateDir();
    const maxLogBytes = 256;
    const sup = track(new Supervisor(dir, { maxLogBytes }));

    await sup.apply(
      {},
      {
        noisy: {
          argv: [
            NODE,
            "-e",
            `for (let i = 0; i < 60; i++) console.log("line-" + String(i).padStart(3, "0") + "-xxxxxxxxxx");
             console.error("FINAL_TAIL_MARKER");`,
          ],
        },
      },
    );

    const res = await sup.runJob("noisy");
    expect(res.ok).toBe(true);

    const logPath = join(dir, "noisy.log");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    expect(statSync(logPath).size).toBeLessThanOrEqual(maxLogBytes);
    expect(readFileSync(logPath, "utf8")).toContain("FINAL_TAIL_MARKER");
  });

  test("close terminates all services and jobs with no child or timer leaks and is idempotent", async () => {
    const dir = makeStateDir();
    const countOf = (kind: string) => process.getActiveResourcesInfo().filter((r) => r === kind).length;
    const baselineTimers = countOf("Timeout");
    const baselineChildren = countOf("ChildProcess");

    const sup = track(new Supervisor(dir, { termGraceMs: 150 }));

    await sup.apply(
      {
        s1: { argv: LONG_RUNNING_ARGV },
        s2: { argv: LONG_RUNNING_ARGV },
      },
      {
        j1: { argv: LONG_RUNNING_ARGV, every: "50ms", onWake: true, timeout: "5s" },
      },
    );

    const runningJob = sup.runJob("j1");
    await vi.waitFor(() => {
      expect(sup.status().jobs.j1!.pid).not.toBeNull();
    });
    sup.wake();

    const pids = [sup.status().services.s1!.pid!, sup.status().services.s2!.pid!, sup.status().jobs.j1!.pid!];

    await Promise.all([sup.close(), sup.close()]);
    const jobRes = await runningJob;
    expect(jobRes.ok).toBe(false);

    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }
    expect(countOf("ChildProcess")).toBeLessThanOrEqual(baselineChildren);
    expect(countOf("Timeout")).toBeLessThanOrEqual(baselineTimers);
    expect(sup.status().closed).toBe(true);
    await expect(sup.apply({}, {})).rejects.toThrow(/closed/);
    await expect(sup.runJob("j1")).rejects.toThrow(/closed/);
  });
});

test("a first monitor failure retries even without a previously persisted deadline", async () => {
  const dir = makeStateDir();
  const marker = join(dir, "ran");
  const sup = track(new Supervisor(dir, { backoffBaseMs: 30 }));
  await sup.apply(
    {},
    {
      monitor: {
        argv: [
          NODE,
          "-e",
          `const fs = require("node:fs");
      if (!fs.existsSync(process.argv[1])) { fs.writeFileSync(process.argv[1], ""); process.exit(1); }
      console.log(JSON.stringify({nextAt:null}));`,
          marker,
        ],
        onStart: true,
        scheduleFromResult: true,
      },
    },
  );
  await vi.waitFor(() => expect(sup.status().jobs.monitor!.disarmed).toBe(true));
  expect(sup.status().jobs.monitor!.runs).toBe(2);
});

test("shutdown kills a grandchild left holding a pipe by its exited parent", async () => {
  const dir = makeStateDir();
  const sup = track(new Supervisor(dir, { termGraceMs: 100 }));
  await sup.apply(
    {
      tree: {
        argv: [
          NODE,
          "-e",
          `require("node:child_process").spawn(process.execPath,
      ["-e", "process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{}, 500)"],
      {stdio:"inherit"}).unref();`,
        ],
      },
    },
    {},
  );
  const pid = await vi.waitFor(() => {
    const n = Number(readFileSync(join(dir, "tree.log"), "utf8"));
    expect(n).toBeGreaterThan(0);
    return n;
  });
  await sup.close();
  await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false));
});

test("reload keeps a future dynamic deadline but removal retires it", async () => {
  const dir = makeStateDir();
  const sup = track(new Supervisor(dir));
  const nextAt = new Date(Date.now() + 60_000).toISOString();
  const job = {
    argv: [NODE, "-e", `console.log(JSON.stringify({nextAt:${JSON.stringify(nextAt)}}))`],
    scheduleFromResult: true,
  };
  await sup.apply({}, { probe: job });
  await sup.runJob("probe");
  await sup.apply({}, { probe: { ...job, timeout: "30s" } });
  expect(sup.status().jobs.probe!.nextAt).toBe(nextAt);
  await sup.apply({}, {});
  expect(JSON.parse(readFileSync(join(dir, "schedules.json"), "utf8"))).toEqual({});
});

test("wake and realign adjust future deadlines, and realign skips onWake jobs", async () => {
  const dir = makeStateDir();
  let elapsed = 0;
  const now = () => Date.now() + elapsed;
  const sup = track(new Supervisor(dir, { now }));
  await sup.apply(
    {},
    {
      probe: { argv: [NODE, "-e", ""], every: "1h" },
      waker: { argv: [NODE, "-e", ""], onWake: true },
    },
  );
  elapsed = 3_600_000 - 250;
  sup.realign();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(sup.status().jobs.probe!.runs).toBe(0);
  expect(sup.status().jobs.waker!.runs).toBe(0);
  await vi.waitFor(() => expect(sup.status().jobs.probe!.runs).toBe(1));
  expect(sup.status().jobs.waker!.runs).toBe(0);

  sup.wake();
  await vi.waitFor(() => expect(sup.status().jobs.waker!.runs).toBe(1));
});

test("every limits failed dynamic retries without overriding a successful null deadline", async () => {
  const dir = makeStateDir();
  const sup = track(new Supervisor(dir));
  const probe = { argv: [NODE, "-e", "process.exit(1)"], every: "5m", scheduleFromResult: true };
  await sup.apply({}, { probe });
  const failed = await sup.runJob("probe");
  expect(failed.ok).toBe(false);
  expect(Date.parse(failed.nextAt!) - Date.parse(sup.status().jobs.probe!.lastExitAt!)).toBe(300_000);
  await sup.apply(
    {},
    { probe: { ...probe, argv: [NODE, "-e", "console.log(JSON.stringify({nextAt:null}))"] } },
  );
  expect((await sup.runJob("probe")).ok).toBe(true);
  expect(sup.status().jobs.probe!.disarmed).toBe(true);
});

describe("rotating logs, on-demand health diagnostics, and lifecycle hooks", () => {
  test("rotates service logs across bounded backups and stitches tail via readRotatedLog", () => {
    const dir = makeStateDir();
    const logPath = join(dir, "svc.log");
    for (let i = 0; i < 6; i++) {
      appendLog(logPath, Buffer.from(`chunk-${i}-` + "x".repeat(40) + "\n"), 60, 2);
    }
    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(existsSync(`${logPath}.2`)).toBe(true);
    expect(existsSync(`${logPath}.3`)).toBe(false);
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
    const stitched = readRotatedLog(logPath, 150, 2);
    expect(stitched).toContain("chunk-4-");
    expect(stitched).toContain("chunk-5-");
  });

  test("samples live CPU and RSS on demand without background polling", async () => {
    const dir = makeStateDir();
    const sampledPids: number[][] = [];
    const sup = track(
      new Supervisor(dir, {
        sampleProcesses: async (pids) => {
          sampledPids.push(pids);
          return new Map(pids.map((pid) => [pid, { cpuPercent: 12.34, rssBytes: 64 * 1024 * 1024 }]));
        },
      }),
    );

    await sup.apply(
      { bridge: { argv: LONG_RUNNING_ARGV } },
      { worker: { argv: LONG_RUNNING_ARGV } },
    );
    const runningJob = sup.runJob("worker");
    await vi.waitFor(() => {
      expect(sup.status().jobs.worker!.pid).not.toBeNull();
    });

    const svcPid = sup.status().services.bridge!.pid!;
    const jobPid = sup.status().jobs.worker!.pid!;

    // No background polling occurs while children run; status() stays synchronous and unsampled.
    await new Promise((r) => setTimeout(r, 80));
    expect(sampledPids).toHaveLength(0);
    expect(sup.status().services.bridge!.cpuPercent).toBeNull();
    expect(sup.status().services.bridge!.rssBytes).toBeNull();
    expect(sup.status().services.bridge!.startedAt).not.toBeNull();

    // Explicit health() samples every running child once on demand.
    const report = await sup.health();
    expect(sampledPids).toHaveLength(1);
    expect(sampledPids[0]!.sort()).toEqual([svcPid, jobPid].sort());
    expect(report.services.bridge!.cpuPercent).toBe(12.3);
    expect(report.services.bridge!.rssBytes).toBe(64 * 1024 * 1024);
    expect(report.jobs.worker!.cpuPercent).toBe(12.3);
    expect(report.jobs.worker!.rssBytes).toBe(64 * 1024 * 1024);

    // After close, health() does not invoke sampleProcesses.
    await sup.close();
    await runningJob;
    const afterClose = await sup.health();
    expect(sampledPids).toHaveLength(1);
    expect(afterClose.closed).toBe(true);
    expect(afterClose.services.bridge!.cpuPercent).toBeNull();
  });

  test("logs service exits, explicit restarts, job failures, and wake events", async () => {
    const dir = makeStateDir();
    const events: string[] = [];
    const sup = track(
      new Supervisor(dir, {
        backoffBaseMs: 40,
        backoffMaxMs: 80,
        log: (line) => events.push(line),
      }),
    );

    await sup.apply(
      {
        flapper: { argv: [NODE, "-e", "process.exit(1)"] },
        steady: { argv: LONG_RUNNING_ARGV },
      },
      {
        bad: { argv: [NODE, "-e", "process.exit(3)"] },
      },
    );

    await vi.waitFor(() => {
      expect(events.some((line) => line.includes("service flapper exited (1)"))).toBe(true);
    });

    await sup.restart("steady");
    expect(events).toContain("restarting service steady");

    const res = await sup.runJob("bad");
    expect(res.ok).toBe(false);
    expect(events.some((line) => line.includes("job bad failed: Exited with 3"))).toBe(true);

    sup.wake();
    expect(events).toContain("wake: re-evaluating jobs");
  });
});
