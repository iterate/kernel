// A job's scripts, run by this machine's `sh` as the container runs them: the job outlives the call
// that started it, leaves its exit code and its output, sends its output as it comes, and tells of
// its end with one request. And what the container's object reads from the status script
// (`jobEndOf`).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import {
  JOB_OUTPUT_HELD_CHARACTERS,
  JOB_STATUS,
  jobEndOf,
  jobFilesOf,
  RUN_JOB,
  START_JOB,
} from "./jobs.ts";

type Batch = {
  seq: number;
  pieces: { stream: string; text: string }[];
  dropped?: number;
};

const run = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A directory for the jobs' files, and a server that stands for the mind's egress: `told` holds
 *  each end that a job told of, `next()` waits for the next one, and `printed` holds each batch of
 *  output, by its job. `slow` holds each answer to a batch for that long. */
async function sandbox({ slow = 0 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "iterate-jobs-"));
  const told: string[] = [];
  const printed = new Map<string, Batch[]>();
  const waiting: ((url: string) => void)[] = [];
  const waitingForOutput: (() => void)[] = [];
  const server = createServer((request, response) => {
    const said = `${request.method} ${request.url}`;
    const url = new URL(request.url!, "http://egress");
    if (url.pathname === "/.iterate/sandbox/job-output") {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const job = url.searchParams.get("job")!;
        printed.set(job, [...(printed.get(job) ?? []), JSON.parse(body)]);
        waitingForOutput.shift()?.();
        setTimeout(() => response.writeHead(204).end(), slow);
      });
      return;
    }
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
    printed,
    at: (job: string) => jobFilesOf(job, directory).at,
    next: () => new Promise<string>((resolve) => waiting.push(resolve)),
    nextOutput: () => new Promise<void>((resolve) => waitingForOutput.push(resolve)),
    start: (job: string, command: string[]) =>
      run("sh", [
        "-c",
        START_JOB,
        "sh",
        RUN_JOB,
        jobFilesOf(job, directory).at,
        `http://127.0.0.1:${port}/.iterate/sandbox/job-ended?job=${job}`,
        `http://127.0.0.1:${port}/.iterate/sandbox/job-output?job=${job}`,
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

test("a job's output reaches the mind while it runs, by stream and in order, and all of it before its end", async () => {
  const box = await sandbox();
  const first = box.nextOutput();
  const ended = box.next();
  // the job waits for a file that the test makes once the first output has arrived
  await box.start("11", [
    "sh",
    "-c",
    'echo first; while [ ! -f "$0.go" ]; do sleep 0.05; done; echo second >&2; printf "\\303"; sleep 0.3; printf "\\251\\n"; exit 2',
    box.at("11"),
  ]);
  await first;
  const whileRunning = {
    status: await box.status("11"),
    printed: box.printed.get("11"),
  };
  await writeFile(`${box.at("11")}.go`, "");
  await ended;
  const batches = box.printed.get("11")!;
  // exact: the first batch came while the job waited; each batch's seq follows the last
  expect({
    whileRunning,
    pieces: joined(batches),
    seqs: batches.map((batch) => batch.seq),
    end: await box.status("11"),
  }).toEqual({
    whileRunning: {
      status: undefined,
      printed: [{ seq: 0, pieces: [{ stream: "stdout", text: "first\n" }] }],
    },
    pieces: [
      { stream: "stdout", text: "first\n" },
      { stream: "stderr", text: "second\n" },
      // a character whose bytes came apart arrives whole
      { stream: "stdout", text: "\u00e9\n" },
    ],
    seqs: seqsOf(batches),
    end: expect.objectContaining({
      exitCode: 2,
      output: "first\nsecond\n\u00e9\n",
    }),
  });
});

test("a job that prints faster than the mind takes it sends bounded batches, and counts what it dropped", async () => {
  const box = await sandbox({ slow: 300 });
  const ended = box.next();
  const lines = 20_000;
  await box.start("12", [
    "sh",
    "-c",
    `i=0; while [ $i -lt ${lines} ]; do echo line $i; i=$((i+1)); done; echo the end`,
  ]);
  await ended;
  const batches = box.printed.get("12")!;
  const printed = (await readFile(`${box.at("12")}.log`, "utf8")).length;
  const sent = batches
    .flatMap((batch) => batch.pieces)
    .reduce((size, { text }) => size + text.length, 0);
  const dropped = batches.reduce((size, batch) => size + (batch.dropped ?? 0), 0);
  expect({
    largest: Math.max(
      ...batches.map((batch) => batch.pieces.reduce((size, { text }) => size + text.length, 0)),
    ),
    accounted: sent + dropped,
    dropped: dropped > 0,
    seqs: batches.map((batch) => batch.seq),
    last: batches.at(-1)!.pieces.at(-1)!.text.endsWith("line 19999\nthe end\n"),
  }).toEqual({
    largest: JOB_OUTPUT_HELD_CHARACTERS,
    accounted: printed,
    dropped: true,
    seqs: seqsOf(batches),
    last: true,
  });
});

test("a job whose process is gone and left no exit code is ended with an error", async () => {
  const box = await sandbox();
  // the job's own script is killed, by the pid that it wrote: it dies before it writes an exit code
  await box.start("9", ["sh", "-c", 'echo half; kill -9 "$(cat "$0.pid")"; sleep 5', box.at("9")]);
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

/** The pieces of the batches, with the pieces of one stream that follow each other as one. */
function joined(batches: Batch[]) {
  const pieces: { stream: string; text: string }[] = [];
  for (const { stream, text } of batches.flatMap((batch) => batch.pieces)) {
    const last = pieces.at(-1);
    if (last?.stream === stream) last.text += text;
    else pieces.push({ stream, text });
  }
  return pieces;
}

/** The seq that each batch must have: its first piece's place among all of them. */
function seqsOf(batches: Batch[]) {
  let seq = 0;
  return batches.map((batch) => {
    const at = seq;
    seq += batch.pieces.length;
    return at;
  });
}
