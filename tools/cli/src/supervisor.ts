// One child per name. A service runs again when it exits. A job runs when due.
// Reconfiguration replaces only changed entries. Child output is always bounded.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { writePrivateJson } from "./config.ts";

const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
export function parseDuration(s: string) {
  if (!/^(?:\d+(?:ms|s|m|h|d))+$/.test(s)) return null;
  let ms = 0;
  for (const [, n, unit] of s.matchAll(/(\d+)(ms|s|m|h|d)/g)) ms += Number(n) * units[unit!]!;
  return ms > 0 && ms <= 2_147_483_647 ? ms : null;
}
const duration = v.pipe(
  v.string(),
  v.check((s) => parseDuration(s) !== null, "Use a duration like 2m"),
);
const text = v.pipe(v.string(), v.regex(/^[^\0]*$/));
export const Service = v.strictObject({
  argv: v.pipe(
    v.array(text),
    v.minLength(1),
    v.check((args) => !!args[0]),
  ),
  env: v.optional(v.record(v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/)), text)),
});
export const Job = v.strictObject({
  ...Service.entries,
  every: v.optional(duration),
  onStart: v.optional(v.boolean()),
  onWake: v.optional(v.boolean()),
  timeout: v.optional(duration),
  scheduleFromResult: v.optional(v.boolean()),
});
type Job = v.InferOutput<typeof Job>;
type Service = v.InferOutput<typeof Service>;
const deadline = v.nullable(v.pipe(v.string(), v.isoTimestamp()));
const iso = (time: number) => new Date(time).toISOString();
type Timer = ReturnType<typeof setTimeout>;
type Result = {
  ok: boolean;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
  nextAt: string | null;
};
export type ProcessSample = {
  cpuPercent: number;
  rssBytes: number;
};

type Entry = {
  name: string;
  spec: Job;
  job: boolean;
  stopped: boolean;
  running?: Promise<Result>;
  child?: ChildProcess;
  timer?: Timer;
  kill?: Timer;
  runs: number;
  failures: number;
  lastExit: string | null;
  next: string | null;
  code: number | null;
  last?: Result;
  cpuPercent: number | null;
  rssBytes: number | null;
  highCpuSince: number | null;
  runaway: boolean;
  runawaySince: string | null;
  runawayReason: string | null;
  lastRunawayAlertAt: number;
};

export function sampleProcesses(pids: number[]): Promise<Map<number, ProcessSample>> {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (!unique.length) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile("ps", ["-o", "pid=,pcpu=,rss=", "-p", unique.join(",")], { timeout: 5_000 }, (err, stdout) => {
      const out = new Map<number, ProcessSample>();
      if (err && !stdout) return resolve(out);
      for (const line of String(stdout).split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const cpuPercent = Number(parts[1]);
        const rssKb = Number(parts[2]);
        if (Number.isInteger(pid) && Number.isFinite(cpuPercent) && Number.isFinite(rssKb)) {
          out.set(pid, { cpuPercent, rssBytes: Math.round(rssKb * 1024) });
        }
      }
      resolve(out);
    });
  });
}

const defaults = {
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  stableMs: 30_000,
  termGraceMs: 5000,
  wakeCoalesceMs: 3000,
  maxLogBytes: 1024 * 1024,
  logRotations: 4,
  healthCheckMs: 15_000,
  runawayCpuPercent: 75,
  runawayWindowMs: 120_000,
  runawayAlertEveryMs: 300_000,
  sampleProcesses,
  onAlert: undefined as ((line: string) => void) | undefined,
  now: Date.now,
};

export function appendLog(
  path: string,
  data: Buffer,
  limit = defaults.maxLogBytes,
  rotations = defaults.logRotations,
) {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size + data.length <= limit) return appendFileSync(path, data, { mode: 0o600 });
  if (rotations > 0) {
    if (existsSync(path)) {
      for (let i = rotations - 1; i >= 1; i--) {
        const from = `${path}.${i}`;
        if (existsSync(from)) renameSync(from, `${path}.${i + 1}`);
      }
      renameSync(path, `${path}.1`);
    }
    return writeFileSync(path, data.length > limit ? data.subarray(-limit) : data, { mode: 0o600 });
  }
  const tail =
    size && data.length < limit ? readFileSync(path).subarray(-Math.floor(limit / 2)) : Buffer.alloc(0);
  writeFileSync(path, Buffer.concat([tail, data]).subarray(-limit), { mode: 0o600 });
}

export function readRotatedLog(path: string, maxBytes = 32 * 1024, rotations = defaults.logRotations) {
  const current = readFileSync(path);
  if (current.length >= maxBytes || rotations <= 0) return current.subarray(-maxBytes).toString("utf8");
  const chunks: Buffer[] = [current];
  let total = current.length;
  for (let i = 1; i <= rotations && total < maxBytes; i++) {
    const olderPath = `${path}.${i}`;
    if (!existsSync(olderPath)) break;
    const older = readFileSync(olderPath);
    const need = maxBytes - total;
    chunks.unshift(older.length > need ? older.subarray(-need) : older);
    total += Math.min(older.length, need);
  }
  return Buffer.concat(chunks).subarray(-maxBytes).toString("utf8");
}

export class Supervisor {
  private entries = new Map<string, Entry>();
  private schedules: Record<string, string | null>;
  private dir: string;
  private path: string;
  private settings: typeof defaults;
  private wakeTimer?: Timer;
  private healthTimer?: ReturnType<typeof setInterval>;
  private healthRun?: Promise<void>;
  private closed = false;
  private changes = Promise.resolve();

  constructor(dir: string, options: Partial<typeof defaults> = {}) {
    this.settings = { ...defaults, ...options };
    this.dir = dir;
    this.path = join(dir, "schedules.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.schedules = existsSync(this.path)
      ? v.parse(v.record(v.string(), deadline), JSON.parse(readFileSync(this.path, "utf8")))
      : {};
  }

  status() {
    const list = (jobs: boolean) =>
      Object.fromEntries(
        [...this.entries.values()]
          .filter((e) => e.job === jobs)
          .map(
            (e) =>
              [
                e.name,
                {
                  running: !!e.running,
                  pid: e.child?.pid ?? null,
                  runs: e.runs,
                  restarts: Math.max(0, e.runs - 1),
                  lastExitCode: e.code,
                  lastExitAt: e.lastExit,
                  lastSignal: e.last?.signal ?? null,
                  lastTimedOut: e.last?.timedOut ?? false,
                  lastError: e.last?.error ?? null,
                  consecutiveFailures: e.failures,
                  nextAt: e.next,
                  disarmed: !!e.spec.scheduleFromResult && !e.next && this.schedules[e.name] === null,
                  cpuPercent: e.cpuPercent,
                  rssBytes: e.rssBytes,
                  runaway: e.runaway,
                  runawaySince: e.runawaySince,
                  runawayReason: e.runawayReason,
                },
              ] as const,
          ),
      );
    return { closed: this.closed, services: list(false), jobs: list(true) };
  }

  private change(fn: () => Promise<void>) {
    const op = this.changes.then(() => {
      if (this.closed) throw new Error("Supervisor closed");
      return fn();
    });
    this.changes = op.catch(() => {});
    return op;
  }

  async apply(services: Record<string, Service>, jobs: Record<string, Job>) {
    const next = new Map<string, { spec: Job; job: boolean }>();
    for (const [job, specs] of [
      [false, services],
      [true, jobs],
    ] as const) {
      for (const [name, raw] of Object.entries(specs)) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) throw new Error(`Invalid name ${name}`);
        if (next.has(name)) throw new Error(`${name} is both a service and a job`);
        next.set(name, { job, spec: v.parse(job ? Job : Service, raw) });
      }
    }
    return this.change(async () => {
      await Promise.all(
        [...this.entries.values()].map(async (e) => {
          const item = next.get(e.name);
          if (item && e.job === item.job && isDeepStrictEqual(e.spec, item.spec)) return;
          await this.stop(e);
          this.entries.delete(e.name);
          if (!item?.spec.scheduleFromResult && Object.hasOwn(this.schedules, e.name)) {
            delete this.schedules[e.name];
            writePrivateJson(this.path, this.schedules);
          }
        }),
      );
      for (const [name, { job, spec }] of next) {
        if (this.closed || this.entries.has(name)) continue;
        const entry: Entry = {
          name,
          spec,
          job,
          stopped: false,
          runs: 0,
          failures: 0,
          lastExit: null,
          next: null,
          code: null,
          cpuPercent: null,
          rssBytes: null,
          highCpuSince: null,
          runaway: false,
          runawaySince: null,
          runawayReason: null,
          lastRunawayAlertAt: 0,
        };
        this.entries.set(name, entry);
        const saved = spec.scheduleFromResult && this.schedules[name];
        if (!job || spec.onStart || (saved && Date.parse(saved) <= this.settings.now())) void this.run(entry);
        else if (saved) this.schedule(entry, Date.parse(saved));
        else if (spec.every && !spec.scheduleFromResult)
          this.schedule(entry, this.settings.now() + parseDuration(spec.every)!);
      }
      this.syncHealthTimer();
    });
  }

  private syncHealthTimer() {
    const hasServices = [...this.entries.values()].some((e) => !e.job && !e.stopped);
    if (!hasServices || this.closed || this.settings.healthCheckMs <= 0) {
      if (this.healthTimer) {
        clearInterval(this.healthTimer);
        this.healthTimer = undefined;
      }
      return;
    }
    if (!this.healthTimer) {
      this.healthTimer = setInterval(() => {
        void this.checkHealth();
      }, this.settings.healthCheckMs);
    }
  }

  checkHealth(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.healthRun) return this.healthRun;
    const run = (async () => {
      const active = [...this.entries.values()].filter((e) => !e.job && e.child?.pid && !e.stopped);
      if (!active.length) return;
      const samples = await this.settings.sampleProcesses(active.map((e) => e.child!.pid!));
      if (this.closed) return;
      const now = this.settings.now();
      const { runawayCpuPercent, runawayWindowMs, runawayAlertEveryMs, maxLogBytes, logRotations, onAlert } =
        this.settings;
      for (const e of active) {
        const pid = e.child?.pid;
        if (!pid) continue;
        const sample = samples.get(pid);
        if (!sample) continue;
        const cpu = Math.round(sample.cpuPercent * 10) / 10;
        const rssMb = Math.round(sample.rssBytes / (1024 * 1024));
        e.cpuPercent = cpu;
        e.rssBytes = sample.rssBytes;
        const path = join(this.dir, e.name + ".log");
        if (cpu >= runawayCpuPercent) {
          if (e.highCpuSince === null) e.highCpuSince = now;
          const sustainedMs = now - e.highCpuSince;
          if (sustainedMs >= runawayWindowMs) {
            e.runaway = true;
            e.runawaySince ??= iso(e.highCpuSince);
            e.runawayReason = `Sustained high CPU (${cpu}% >= ${runawayCpuPercent}% for ${Math.round(sustainedMs / 1000)}s, rss ${rssMb} MiB)`;
            if (now - e.lastRunawayAlertAt >= runawayAlertEveryMs) {
              e.lastRunawayAlertAt = now;
              const message = `[daemon watchdog] runaway service ${e.name} (pid ${pid}): ${e.runawayReason}`;
              try {
                appendLog(path, Buffer.from(`\n${iso(now)} ${message}\n`), maxLogBytes, logRotations);
              } catch {}
              onAlert?.(message);
            }
          }
        } else {
          if (e.runaway) {
            const message = `[daemon watchdog] service ${e.name} (pid ${pid}) recovered: cpu ${cpu}%, rss ${rssMb} MiB`;
            try {
              appendLog(path, Buffer.from(`\n${iso(now)} ${message}\n`), maxLogBytes, logRotations);
            } catch {}
            onAlert?.(message);
          }
          e.highCpuSince = null;
          e.runaway = false;
          e.runawaySince = null;
          e.runawayReason = null;
        }
      }
    })();
    const tracked = run.finally(() => {
      if (this.healthRun === tracked) this.healthRun = undefined;
    });
    this.healthRun = tracked;
    return tracked;
  }

  private schedule(e: Entry, at: number) {
    e.next = iso(at);
    const check = () => {
      if (e.stopped || this.closed) return;
      const remaining = at - this.settings.now();
      if (remaining <= 0) void this.run(e);
      else e.timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    };
    check();
  }

  private terminate(e: Entry) {
    const pid = e.child?.pid;
    if (!pid || e.kill) return;
    // Each child leads its own process group, including ordinary subprocesses.
    const signal = (kind: NodeJS.Signals) => {
      try {
        process.kill(-pid, kind);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    signal("SIGTERM");
    e.kill = setTimeout(() => signal("SIGKILL"), this.settings.termGraceMs);
  }

  private async stop(e: Entry) {
    e.stopped = true;
    clearTimeout(e.timer);
    this.terminate(e);
    await e.running;
  }

  private run(e: Entry): Promise<Result> {
    if (e.running) return e.running;
    clearTimeout(e.timer);
    e.next = null;
    e.runs++;
    const { argv, env, timeout, scheduleFromResult, every } = e.spec;
    const { now, backoffBaseMs, backoffMaxMs, stableMs, maxLogBytes, logRotations } = this.settings;
    const started = now();
    e.cpuPercent = null;
    e.rssBytes = null;
    e.highCpuSince = null;
    e.runaway = false;
    e.runawaySince = null;
    e.runawayReason = null;
    e.lastRunawayAlertAt = 0;
    const path = join(this.dir, e.name + ".log");
    const log = (data: Buffer) => {
      try {
        appendLog(path, data, maxLogBytes, logRotations);
      } catch {
        /* Keep draining output even on a full disk. */
      }
    };
    const result = Promise.withResolvers<Result>();
    e.running = result.promise;
    let tail = "",
      timedOut = false,
      timer: Timer | undefined,
      error: string | null = null;

    const finish = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      clearTimeout(e.kill);
      e.kill = e.child = e.running = undefined;
      e.cpuPercent = null;
      e.rssBytes = null;
      e.highCpuSince = null;
      e.runaway = false;
      e.runawaySince = null;
      e.runawayReason = null;
      e.code = code;
      const end = now();
      e.lastExit = iso(end);
      if (timedOut) error = "Job timed out";
      else if (code !== 0) error ??= `Exited with ${signal ?? code}`;
      let at: number | null = null;
      if (!error && scheduleFromResult && !e.stopped) {
        try {
          const line = tail.trimEnd().split("\n").at(-1)!;
          const nextAt = v.parse(deadline, JSON.parse(line).nextAt);
          const updated = { ...this.schedules, [e.name]: nextAt };
          writePrivateJson(this.path, updated);
          this.schedules = updated;
          if (nextAt) at = Math.max(end + backoffBaseMs, Date.parse(nextAt));
        } catch {
          error = "Cannot read or save the final JSON line with nextAt";
        }
      }
      const failed = e.job ? !!error : end - started < stableMs;
      e.failures = failed ? e.failures + 1 : 0;
      if (!e.stopped && !this.closed) {
        if (!e.job || (error && (scheduleFromResult || every || e.spec.onWake || e.spec.onStart))) {
          const backoff = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, e.failures - 1));
          at = end + Math.max(backoff, every ? parseDuration(every)! : 0);
        } else if (every && !scheduleFromResult) at = end + parseDuration(every)!;
        if (at !== null) this.schedule(e, at);
        if (error) log(Buffer.from(`\n${e.lastExit} ${error}\n`));
      }
      e.last = { ok: !error, signal, timedOut, nextAt: e.next, error };
      result.resolve(e.last);
    };
    try {
      const child = (e.child = spawn(argv[0]!, argv.slice(1), {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...env },
      }));
      child.stderr.on("data", log);
      child.stdout.on("data", (data: Buffer) => {
        log(data);
        if (scheduleFromResult) tail = (tail + data.toString()).slice(-65536);
      });
      child.once("error", (err) => {
        error = err.message;
      });
      child.once("close", finish);
      if (e.job)
        timer = setTimeout(
          () => {
            timedOut = true;
            this.terminate(e);
          },
          parseDuration(timeout ?? "5m")!,
        );
    } catch (err) {
      error = String(err);
      finish(null, null);
    }
    return result.promise;
  }

  restart(name: string) {
    return this.change(async () => {
      const e = this.entries.get(name);
      if (!e || e.job) throw new Error(`Unknown service ${name}`);
      await this.stop(e);
      e.stopped = false;
      e.failures = 0;
      if (!this.closed) void this.run(e);
    });
  }

  async runJob(name: string) {
    await this.changes;
    if (this.closed) throw new Error("Supervisor closed");
    const e = this.entries.get(name);
    if (!e?.job || e.stopped) throw new Error(`Unknown job ${name}`);
    return this.run(e);
  }

  wake() {
    clearTimeout(this.wakeTimer);
    if (this.closed) return;
    this.wakeTimer = setTimeout(() => {
      for (const e of this.entries.values()) {
        if (!e.job || this.closed || e.stopped) continue;
        if (e.spec.onWake) void this.run(e);
        else if (e.next) {
          // Sleep can pause the monotonic timer even for deadlines still in the future.
          clearTimeout(e.timer);
          this.schedule(e, Date.parse(e.next));
        }
      }
    }, this.settings.wakeCoalesceMs);
  }

  async close() {
    this.closed = true;
    clearTimeout(this.wakeTimer);
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    await this.changes;
    await this.healthRun;
    await Promise.all([...this.entries.values()].map((e) => this.stop(e)));
  }
}
