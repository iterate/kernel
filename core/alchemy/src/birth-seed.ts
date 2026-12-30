import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatheredTree, originBeside, reposNamedIn, type SourceFiles } from "iterate/publication-check";
import type { MindConfig } from "./config.ts";

const DEFAULT_REF = "refs/heads/main";
const MAX_BUFFER = 24 * 1024 * 1024;

function runGit(cwd: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, encoding: "buffer", maxBuffer: MAX_BUFFER, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

// Read Git objects directly. A checkout would follow symlinks and apply local filters.
async function readRepo(origin: string, ref = DEFAULT_REF): Promise<{ oid: string; files: SourceFiles }> {
  const cwd = await mkdtemp(join(tmpdir(), "iterate-birth-"));
  const git = (args: string[], input?: string) => runGit(cwd, args, input);
  try {
    await git(["init", "--bare", "-q"]);
    await git(["fetch", "-q", "--no-tags", "--depth=1", "--", origin, ref]);
    const [oidBuf, treeBuf] = await Promise.all([
      git(["rev-parse", "FETCH_HEAD^{commit}"]),
      git(["ls-tree", "-rz", "FETCH_HEAD^{commit}"]),
    ]);
    const oid = oidBuf.toString().trim();
    const blobs = treeBuf.toString().split("\0").flatMap(row => {
      const match = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(row);
      return match ? [{ oid: match[1]!, path: match[2]! }] : [];
    });
    const files: SourceFiles = Object.create(null);
    if (blobs.length === 0) return { oid, files };
    const data = await git(["cat-file", "--batch"], blobs.map(b => b.oid + "\n").join(""));
    let offset = 0;
    for (const blob of blobs) {
      const end = data.indexOf(10, offset);
      if (end < 0) throw Error("Missing Git blob for " + blob.path);
      const [id, type, size] = data.toString("ascii", offset, end).split(" ");
      if (id !== blob.oid || type !== "blob") throw Error("Missing Git blob for " + blob.path);
      const bytes = data.subarray(end + 1, end + 1 + Number(size));
      files[blob.path] = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString() : { base64: bytes.toString("base64") };
      offset = end + 2 + bytes.length;
    }
    return { oid, files };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Use the same import graph as later publications. Pin the first pulls to these exact commits.
export async function fetchBirthTree({ repos, entry }: Pick<MindConfig, "repos" | "entry">) {
  const sources = new Map(repos.map(repo => [repo.path, repo]));
  const files = new Map<string, SourceFiles>();
  const reads = new Map<string, Promise<{ oid: string; files: SourceFiles }>>();
  const load = (origin: string, ref = DEFAULT_REF) => {
    const key = `${origin.replace(/\/$/, "")}\0${ref}`;
    let reading = reads.get(key);
    if (!reading) {
      reading = readRepo(origin, ref);
      reads.set(key, reading);
    }
    return reading;
  };
  return gatheredTree({
    entry,
    commitOf: async path => {
      const repo = sources.get(path);
      if (!repo?.origin) return null;
      const tree = await load(repo.origin, repo.ref);
      files.set(path, tree.files);
      const pkg = tree.files["package.json"];
      if (path === entry.repo && typeof pkg === "string") {
        for (const { path, from } of reposNamedIn(pkg))
          if (!sources.has(path)) sources.set(path, { path, origin: originBeside(repo.origin, from) });
      }
      return tree.oid;
    },
    filesOf: async path => files.get(path)!,
  });
}
