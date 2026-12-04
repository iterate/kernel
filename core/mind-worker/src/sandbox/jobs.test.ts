// A job's three scripts, run by this machine's `sh` as the container runs them: the job outlives
// the call that started it, leaves its exit code and its output, and tells of its end with one
// request. And what the container's object reads from the status script (`jobEndOf`).
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { JOB_STATUS, jobEndOf, jobFilesOf, RUN_JOB, START_JOB } from "./jobs.ts";

const run = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A directory for the jobs' files, and a server that stands for the mind's egress: `told` holds
 *  each request of a job, and `next()` waits for the next one. */
async function sandbox() {
  const directory = await mkdtemp(join(tmpdir(), "iterate-jobs-"));
  const told: string[] = [];
  const waiting: ((url: string) => void)[] = [];
  const server = createServer((request, response) => {
    const said = `${request.method} ${request.url}`;
    told.push(said);
    waiting.shift()?.(said);
    response.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise((resolve) => server.close(resolve)),
    () => rm(directory, { recursive: true, force: true }),
  );
  const { port } = server.address() as AddressInfo;
  const known = { key: "build", startedOffset: 7, startedAt: 1_000 };
  return {
    told,
    next: () => new Promise<string>((resolve) => waiting.push(resolve)),
    start: (job: string, command: string[]) =>
      run("sh", [
        "-c",
        START_JOB,
        "sh",
        RUN_JOB,
        jobFilesOf(job, directory).at,
        `http://127.0.0.1:${port}/.iterate/sandbox/job-ended?job=${job}`,
        ...command,
      ]),
    status: async (job: string) => {
      const { stdout } = await run("sh", ["-c", JOB_STATUS, "sh", jobFilesOf(job, directory).at], {
        encoding: "buffer",
      });
      return jobEndOf(job, known, new Uint8Array(stdout), 3_000);
    },
  };
}

test("a job outlives the call that started it, and tells of its end once with its exit code and its output", async () => {
  const box = await sandbox();
  const ended = box.next();
  // the start answers while the command still waits for a line that the test has not sent
  await box.start("7", ["sh", "-c", "echo building; sleep 0.3; echo failed >&2; exit 3"]);
  const whileRunning = await box.status("7");
  const said = await ended;
  // exact: one request, which names the job, and an end read from the job's own files
  expect({ whileRunning, said, told: box.told, end: await box.status("7") }).toEqual({
    whileRunning: undefined,
    said: "POST /.iterate/sandbox/job-ended?job=7",
    told: ["POST /.iterate/sandbox/job-ended?job=7"],
    end: {
      job: "7",
      key: "build",
      startedOffset: 7,
      exitCode: 3,
      durationMs: 2_000,
      output: "building\nfailed\n",
      truncated: false,
    },
  });
});

test("a command that does not exist ends the job with the shell's exit code 127", async () => {
  const box = await sandbox();
  const ended = box.next();
  await box.start("8", ["no-such-command-of-this-test"]);
  await ended;
  expect(await box.status("8")).toMatchObject({ job: "8", exitCode: 127, truncated: false });
});

test("a job whose process is gone and left no exit code is ended with an error", async () => {
  const box = await sandbox();
  // `kill -9 $$` in the job's own script: the script dies before it writes an exit code
  await box.start("9", ["sh", "-c", "echo half; kill -9 $PPID; sleep 5"]);
  const end = await untilEnded(() => box.status("9"));
  expect({ end, told: box.told }).toEqual({
    end: {
      job: "9",
      key: "build",
      startedOffset: 7,
      error: "the job's process is gone and left no exit code",
      durationMs: 2_000,
      output: "half\n",
      truncated: false,
    },
    told: [],
  });
});

test("a long log is cut to its end, and says that it was cut", async () => {
  const box = await sandbox();
  const ended = box.next();
  await box.start("10", ["sh", "-c", "head -c 9000 /dev/zero | tr '\\0' a; echo; echo the end"]);
  await ended;
  const end = await box.status("10");
  expect({
    truncated: end?.truncated,
    exitCode: end?.exitCode,
    tail: end?.output.slice(-9),
    length: end?.output.length,
  }).toEqual({ truncated: true, exitCode: 0, tail: "\nthe end\n", length: 4000 });
});

test.for([
  {
    name: "a job that runs has no end",
    printed: "running\n12\nsome output\n",
    expected: undefined,
  },
  { name: "a status that printed nothing is no end", printed: "", expected: undefined },
  {
    name: "a job with no log ended with no output",
    printed: "exit 0\n0\n",
    expected: { exitCode: 0, output: "", truncated: false },
  },
])("$name", ({ printed, expected }) => {
  const end = jobEndOf(
    "1",
    { startedOffset: 1, startedAt: 0 },
    new TextEncoder().encode(printed),
    5,
  );
  if (!expected) return expect(end).toBeUndefined();
  // exact: a job that names no key has no `key` in its end
  expect(end).toEqual({ job: "1", startedOffset: 1, durationMs: 5, ...expected });
});

/** The status is asked again until it is an end: only the kill of the test above is waited for
 *  like this, since a killed script sends no word. */
async function untilEnded<T>(status: () => Promise<T | undefined>): Promise<T> {
  for (let tries = 0; tries < 100; tries++) {
    const end = await status();
    if (end) return end;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the job did not end");
}
