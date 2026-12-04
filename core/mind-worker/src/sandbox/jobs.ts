// A JOB: a command in a sandbox that outlives the call that started it (`startJob`), and whose end
// the sandbox's log says once (`events.iterate.com/sandbox/job-ended`). The three scripts here run
// in the container; its object (./container.ts) starts them and reads what they print.
import { outputForLog } from "./exec-record.ts";

/** Where a job's files are: `<job>.log` (its output), `<job>.exit` (its exit code, once it has
 *  one) and `<job>.pid`. Any user of the container may write there. */
const JOBS_DIRECTORY = "/tmp/iterate-jobs";
export const jobFilesOf = (job: string, directory = JOBS_DIRECTORY) => ({
  at: `${directory}/${job}`,
  log: `${directory}/${job}.log`,
  exitFile: `${directory}/${job}.exit`,
});

/** `sh -c` runs it with the job's own script (RUN_JOB), the path its files begin with, the address
 *  that hears of its end, and then the command: detached, so the job outlives the call. */
export const START_JOB =
  'run=$1; at=$2; shift 2; mkdir -p -m 1777 "$(dirname -- "$at")" && { setsid nohup sh -c "$run" sh "$at" "$@" >/dev/null 2>&1 </dev/null & }';
/** THE JOB TELLS OF ITS OWN END: the exit code goes to a file first (written whole, then named),
 *  and then one request to the mind says that the file is there. The container's every request is
 *  the egress's (./egress.ts), which answers this one itself. The request is a hint alone: what
 *  the end was is read from the file, and a job whose request never arrived is found at the next
 *  idle check. */
export const RUN_JOB = [
  "at=$1; url=$2; shift 2",
  'echo $$ >"$at.pid"',
  '"$@" >"$at.log" 2>&1 </dev/null',
  'echo $? >"$at.exit.tmp" && mv "$at.exit.tmp" "$at.exit"',
  'if command -v curl >/dev/null 2>&1; then curl -fsS -m 30 -o /dev/null -X POST "$url"',
  'elif command -v node >/dev/null 2>&1; then node -e \'fetch(process.argv[1], { method: "POST" }).catch(() => process.exit(1))\' "$url"',
  "fi",
].join("\n");
/** How a job stands: its exit code, `gone` (its process ended and left none), or `running`. Then
 *  how many bytes its log holds, and the log's end. */
export const JOB_STATUS = [
  "at=$1",
  'ended() { [ -f "$at.exit" ] && echo "exit $(cat "$at.exit")"; }',
  // a process that nothing waits for stays as a zombie, which `kill -0` still finds
  'runs() { kill -0 "$1" 2>/dev/null && ! grep -q "^State:[[:space:]]*Z" "/proc/$1/status" 2>/dev/null; }',
  // the exit code is looked for again after the process was found gone: it may have ended between
  'if ended; then :; elif [ -s "$at.pid" ] && ! runs "$(cat "$at.pid")"; then ended || echo gone; else echo running; fi',
  'if [ -f "$at.log" ]; then wc -c <"$at.log"; tail -c 4000 "$at.log"; else echo 0; fi',
].join("\n");

/** A job that runs, as the container's object keeps it. */
export type SandboxJob = { key?: string; startedOffset: number; startedAt: number };
/** How a job ended (contract.ts `SandboxJobEnded`). */
export type SandboxJobSettled = {
  job: string;
  key?: string;
  startedOffset: number;
  exitCode?: number;
  error?: string;
  durationMs: number;
  output: string;
  truncated: boolean;
};

/** A job's end, read from what JOB_STATUS printed: undefined while it runs. A job that still
 *  "runs" after SANDBOX_MAX_BUSY_MS no longer keeps the sandbox from its stop, and stays known:
 *  its end is still answered when it comes, or with the sandbox's stop. */
export function jobEndOf(
  job: string,
  known: { key?: string; startedOffset: number; startedAt: number },
  printed: Uint8Array,
  now: number,
): SandboxJobSettled | undefined {
  const lineEnd = (from: number) => {
    const at = printed.indexOf(10, from);
    return at === -1 ? printed.byteLength : at;
  };
  const decoder = new TextDecoder();
  const statusEnd = lineEnd(0);
  const status = decoder.decode(printed.subarray(0, statusEnd)).trim();
  if (status === "running" || status === "") return undefined;
  const sizeEnd = lineEnd(statusEnd + 1);
  const size = Number(decoder.decode(printed.subarray(statusEnd + 1, sizeEnd)).trim()) || 0;
  const tail = printed.subarray(Math.min(printed.byteLength, sizeEnd + 1));
  const exit = /^exit (\d+)$/.exec(status);
  const { key, startedOffset, startedAt } = known;
  return {
    job,
    ...(key !== undefined && { key }),
    startedOffset,
    ...(exit
      ? { exitCode: Number(exit[1]) }
      : { error: "the job's process is gone and left no exit code" }),
    durationMs: Math.max(0, now - startedAt),
    output: outputForLog(tail).text,
    truncated: size > tail.byteLength,
  };
}
