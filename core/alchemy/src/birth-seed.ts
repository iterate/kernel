import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatheredTree, originBeside, reposNamedIn, type SourceFiles } from "iterate/publication-check";
import type { MindConfig } from "./config.ts";

// Read Git objects directly. A checkout would follow symlinks and apply local filters.
function readRepo(origin: string, ref = "refs/heads/main") {
  const cwd = mkdtempSync(join(tmpdir(), "iterate-birth-"));
  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd, input, maxBuffer: 24 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  try {
    git(["init", "--bare", "-q"]);
    git(["fetch", "-q", "--no-tags", "--depth=1", "--", origin, ref]);
    const oid = git(["rev-parse", "FETCH_HEAD^{commit}"]).toString().trim();
    const blobs = git(["ls-tree", "-rz", oid]).toString().split("\0").flatMap(row => {
      const match = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(row);
      return match ? [{ oid: match[1]!, path: match[2]! }] : [];
    });
    const data = git(["cat-file", "--batch"], blobs.map(b => b.oid + "\n").join(""));
    let offset = 0;
    const files: SourceFiles = Object.create(null);
    for (const blob of blobs) {
      const end = data.indexOf(10, offset);
      const [id, type, size] = data.toString("ascii", offset, end).split(" ");
      if (id !== blob.oid || type !== "blob") throw Error("Missing Git blob for " + blob.path);
      const bytes = data.subarray(end + 1, end + 1 + Number(size));
      files[blob.path] = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString() : { base64: bytes.toString("base64") };
      offset = end + 2 + bytes.length;
    }
    return { oid, files };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Use the same import graph as later publications. Pin the first pulls to these exact commits.
export async function fetchBirthTree({ repos, entry }: Pick<MindConfig, "repos" | "entry">) {
  const sources = new Map(repos.map(repo => [repo.path, repo]));
  const files = new Map<string, SourceFiles>();
  return gatheredTree({
    entry,
    commitOf: async path => {
      const repo = sources.get(path);
      if (!repo?.origin) return null;
      const tree = readRepo(repo.origin, repo.ref);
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
