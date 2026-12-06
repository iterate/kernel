import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { expect, test } from "vitest";
import {
  buildPack,
  createGitWireTransport,
  encodeCommit,
  hashObject,
  manifestOf,
  PackTooLargeError,
  parsePack,
  parseTree,
  readBlobs,
  readLog,
  type RawGitObject,
} from "./git-wire.ts";

const PLATFORM = { name: "iterate", email: "iterate@example.com" };

test("a commit's author and committer are one line each: a name or address that would start another is refused", () => {
  const commit = (author: { name: string; email: string }) =>
    new TextDecoder().decode(
      encodeCommit({
        author: { ...author, date: new Date(0) },
        committer: PLATFORM,
        message: "a change",
        parents: [],
        tree: "a".repeat(40),
      }),
    );
  expect(commit({ name: "Ada", email: "ada@example.net" })).toBe(
    `tree ${"a".repeat(40)}\nauthor Ada <ada@example.net> 0 +0000\ncommitter iterate <iterate@example.com> 0 +0000\n\na change`,
  );
  // a line break ends the header early, and the real committer's line falls into the message
  for (const author of [
    { name: "Ada", email: "ada@example.net\n\ncommitter someone <else@example.net> 0 +0000" },
    { name: "Ada\ncommitter someone <else@example.net> 0 +0000", email: "ada@example.net" },
    { name: "Ada", email: "ada@example.net> 0 +0000\rx <y" },
    { name: "Ada <ada@example.org>", email: "ada@example.net" },
    { name: "Ada\0", email: "ada@example.net" },
  ])
    expect(() => commit(author)).toThrow("one line");
});

test("a tree that names one subtree many times over is refused, not expanded without end", () => {
  // 60 levels, each naming the level below twice: 2^60 files from 60 small objects. The refusal
  // comes from counting each distinct tree once, so it does not depend on how long a walk takes.
  const objects = new Map<string, RawGitObject>();
  const oidOf = (level: number) => level.toString(16).padStart(40, "0");
  const tree = (entries: [mode: string, name: string, oid: string][]) =>
    Uint8Array.from(
      entries.flatMap(([mode, name, oid]) => [
        ...new TextEncoder().encode(`${mode} ${name}\0`),
        ...oid.match(/../g)!.map((byte) => Number.parseInt(byte, 16)),
      ]),
    );
  objects.set(oidOf(0), {
    oid: oidOf(0),
    type: "tree",
    payload: tree([["100644", "file", "f".repeat(40)]]),
  });
  for (let level = 1; level <= 60; level += 1)
    objects.set(oidOf(level), {
      oid: oidOf(level),
      type: "tree",
      payload: tree([
        ["40000", "a", oidOf(level - 1)],
        ["40000", "b", oidOf(level - 1)],
      ]),
    });
  const started = performance.now();
  expect(() => manifestOf([{ mode: "40000", name: "root", oid: oidOf(60) }], objects)).toThrow(
    "more than 200000 paths",
  );
  // folders with no file in them are paths too: 2^60 empty folders are refused the same way
  objects.set(oidOf(0), { oid: oidOf(0), type: "tree", payload: new Uint8Array() });
  expect(() => manifestOf([{ mode: "40000", name: "root", oid: oidOf(60) }], objects)).toThrow(
    "more than 200000 paths",
  );
  expect(performance.now() - started).toBeLessThan(500);
  objects.set(oidOf(0), {
    oid: oidOf(0),
    type: "tree",
    payload: tree([["100644", "file", "f".repeat(40)]]),
  });
  // an ordinary tree is read as before
  expect([...manifestOf([{ mode: "40000", name: "root", oid: oidOf(2) }], objects).keys()]).toEqual(
    ["root/a/a/file", "root/a/b/file", "root/b/a/file", "root/b/b/file"],
  );
});

test("a tree entry has a name that git itself would take: none that is a way up, empty, or holds a slash", () => {
  const entry = (name: string) =>
    Uint8Array.from([
      ...new TextEncoder().encode(`100644 ${name}\0`),
      ...new Uint8Array(20).fill(0xab),
    ]);
  expect(parseTree(entry("notes.md"))).toEqual([
    { mode: "100644", name: "notes.md", oid: "ab".repeat(20) },
  ]);
  // a name with dots in it is a name; `.git` is one git refuses, as a checkout would become a repo
  expect(parseTree(entry("..notes"))).toHaveLength(1);
  for (const name of ["", ".", "..", "a/b", "/abs", ".git", ".GIT"])
    expect(() => parseTree(entry(name)), JSON.stringify(name)).toThrow("a tree entry is named");
});

test("a pack over the cap says which remote, that a script cannot cut it, and what reads the repo", async () => {
  let asked = 0;
  const transport = createGitWireTransport({
    remote: "https://git.example.com/repos/large",
    authorization: null,
    fetch: async () => {
      asked++;
      return new Response(new Uint8Array(16 * 1024 * 1024 + 1));
    },
  });
  const failure: unknown = await transport
    .fetchPack({ wants: ["a".repeat(40)], haves: [] })
    .catch((error: unknown) => error);
  // a log's read asks for fewer commits on this failure
  expect(failure).toBeInstanceOf(PackTooLargeError);
  const refused = String(failure);
  // the first message's words stay: callers and counts match them
  expect(refused).toContain("answered more than 16777216 bytes");
  expect(refused).toContain("git-upload-pack for https://git.example.com/repos/large");
  expect(refused).toContain("(16 MiB)");
  expect(refused).toContain("read this repo with git itself");
  // the same read answers the same pack: it is not sent again
  expect(asked).toBe(1);
});

test("a pack that is fetched as a stream is the sideband's pack alone, wherever the answer's parts end, and goes into a push as it comes", async () => {
  const pack = Uint8Array.from({ length: 190_000 }, (_, at) => at % 251);
  const frame = (payload: Uint8Array) =>
    Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, "0")), payload]);
  const sideband = (channel: number, payload: Uint8Array) =>
    frame(Buffer.concat([Uint8Array.of(channel), payload]));
  const answer = (...frames: Uint8Array[]) =>
    Buffer.concat([frame(Buffer.from("packfile\n")), ...frames, Buffer.from("0000")]);
  const whole = answer(
    sideband(1, pack.subarray(0, 65_515)),
    sideband(2, Buffer.from("progress")),
    sideband(1, pack.subarray(65_515, 131_030)),
    sideband(1, pack.subarray(131_030)),
  );
  let served: Uint8Array = whole;
  let partSize = 1;
  const pushed: Uint8Array[] = [];
  const transport = createGitWireTransport({
    remote: "https://git.example.com/repos/large",
    authorization: null,
    fetch: async (request) => {
      if (request.url.endsWith("/git-receive-pack")) {
        pushed.push(new Uint8Array(await request.arrayBuffer()));
        return new Response(
          Buffer.concat([frame(Buffer.from("unpack ok\n")), frame(Buffer.from("ok refs/heads/main\n"))]),
        );
      }
      const parts: Uint8Array[] = [];
      for (let at = 0; at < served.length; at += partSize)
        parts.push(served.subarray(at, at + partSize));
      return new Response(
        new ReadableStream({
          pull: (controller) =>
            parts.length > 0 ? controller.enqueue(parts.shift()) : controller.close(),
        }),
      );
    },
  });
  const asked = { wants: ["a".repeat(40)], haves: [] };
  const read = async () =>
    new Uint8Array(await new Response(await transport.fetchPackStream(asked)).arrayBuffer());
  // a part ends inside a frame's length, inside a frame, and at a frame's end
  for (partSize of [7, 65_519, 100_000, whole.length])
    expect(Buffer.compare(await read(), pack), `parts of ${partSize}`).toBe(0);

  partSize = 50_000;
  const update = { oldOid: "0".repeat(40), newOid: "a".repeat(40), ref: "refs/heads/main" };
  expect(await transport.push({ ...update, pack: await transport.fetchPackStream(asked) })).toBe(
    null,
  );
  await transport.push({ ...update, pack });
  // the stream's request is, byte for byte, the request of the same pack held whole
  expect(Buffer.compare(pushed[0]!, pushed[1]!)).toBe(0);

  // an answer that ends inside a frame, a fatal of the remote, and an answer with no pack
  served = whole.subarray(0, 100_000);
  await expect(read()).rejects.toThrow("truncated pkt-line stream");
  await expect(
    transport.push({ ...update, pack: await transport.fetchPackStream(asked) }),
  ).rejects.toThrow("truncated pkt-line stream");
  served = answer(sideband(1, pack.subarray(0, 10)), sideband(3, Buffer.from("out of memory\n")));
  await expect(read()).rejects.toThrow("fetch failed: out of memory");
  served = Buffer.from("0000");
  await expect(read()).rejects.toThrow("the remote sent no pack");
});

test("a delta whose result passes what is left of a pack's total is refused by the total, not by a false object size", async () => {
  // a blob of 100 bytes, and an ofs-delta that copies all of it: 104 bytes declared, 100 more made
  const blob = new Uint8Array(100).fill(7);
  const program = Uint8Array.from([100, 100, 0x90, 100]);
  const first = [Uint8Array.from([0x80 | (3 << 4) | (100 & 15), 100 >> 4]), deflateSync(blob)];
  const distance = first[0]!.length + first[1]!.length;
  const body = Buffer.concat([
    Buffer.from("PACK"),
    Uint8Array.from([0, 0, 0, 2, 0, 0, 0, 2]),
    ...first,
    Uint8Array.from([(6 << 4) | 4, distance]),
    deflateSync(program),
  ]);
  const pack = Buffer.concat([body, createHash("sha1").update(body).digest()]);
  expect(await parsePack(pack, { maxObjectBytes: 1000, maxTotalObjectBytes: 204 })).toHaveLength(2);
  const refused = await parsePack(pack, { maxObjectBytes: 1000, maxTotalObjectBytes: 150 }).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(PackTooLargeError);
  expect(String(refused)).toContain("pack objects exceed 150 bytes in total");
  // an object over its own limit is still named as one
  await expect(parsePack(pack, { maxObjectBytes: 50 })).rejects.toThrow(
    "pack object exceeds 50 bytes",
  );
});

// A history of `count` commits, each with a tree of `fileBytes`, behind a remote that answers as
// Artifacts does: a fetch of n commits that asks for no file still brings each one's trees.
async function historyOf(count: number, fileBytes: number, maxTotalObjectBytes: number) {
  const objects = new Map<string, RawGitObject>();
  const tree = "a".repeat(40);
  const oids: string[] = [];
  const files = new Map<string, Uint8Array>();
  for (let at = 0; at < count; at++) {
    const payload = encodeCommit({
      author: { ...PLATFORM, date: new Date(at * 1000) },
      committer: PLATFORM,
      message: `commit ${at}`,
      parents: oids.slice(-1),
      tree,
    });
    const oid = await hashObject("commit", payload);
    objects.set(oid, { oid, payload, type: "commit" });
    files.set(oid, new Uint8Array(fileBytes).fill(at % 251));
    oids.push(oid);
  }
  const asked: number[] = [];
  const fetchObjects = async (request: { deepen: number; wants: string[]; filter: string }) => {
    expect(request.filter).toBe("blob:none");
    asked.push(request.deepen);
    const sent: { payload: Uint8Array; type: RawGitObject["type"] }[] = [];
    let oid = request.wants[0];
    for (let depth = 0; oid && depth < request.deepen; depth++) {
      const commit = objects.get(oid);
      if (!commit) break;
      sent.push(commit, { payload: files.get(oid)!, type: "tree" });
      oid = oids[oids.indexOf(oid) - 1];
    }
    return parsePack(await buildPack(sent), { maxTotalObjectBytes });
  };
  return { asked, fetchObjects, newestFirst: oids.toReversed() };
}

test("a log longer than one pack holds is read in pages: every commit is answered, in order", async () => {
  // 115 commits of 1000 bytes of files each, and a pack bound of 40 000: no fetch of 64 fits
  const { asked, fetchObjects, newestFirst } = await historyOf(115, 1000, 40_000);
  const log = await readLog({ fetchObjects }, newestFirst[0]!, 200);
  expect(log.map((commit) => commit.oid)).toEqual(newestFirst);
  expect(log[0]!.message).toBe("commit 114");
  expect(log.at(-1)!.parents).toEqual([]);
  // 64 was too large, so the pages stay at 32
  expect(asked).toEqual([32, 64, 32, 32, 32]);
  // a limit is kept, from any commit
  const part = await readLog({ fetchObjects }, newestFirst[10]!, 40);
  expect(part.map((commit) => commit.oid)).toEqual(newestFirst.slice(10, 50));
});

test("a short log of a small repo is one fetch, and a long one grows its pages", async () => {
  const { asked, fetchObjects, newestFirst } = await historyOf(300, 10, Infinity);
  expect(await readLog({ fetchObjects }, newestFirst[0]!, 20)).toHaveLength(20);
  expect(asked).toEqual([20]);
  asked.length = 0;
  expect(await readLog({ fetchObjects }, newestFirst[0]!, 400)).toHaveLength(300);
  expect(asked).toEqual([32, 64, 128, 176]);
  // a commit that the remote does not hold has no log
  expect(await readLog({ fetchObjects }, "b".repeat(40), 5)).toEqual([]);
});

test("a commit whose own trees pass the bound ends the log with that commit's name and the bound", async () => {
  const { asked, fetchObjects, newestFirst } = await historyOf(3, 1000, 500);
  const refused = await readLog({ fetchObjects }, newestFirst[0]!, 3).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(PackTooLargeError);
  expect(String(refused)).toContain(`the log stops at commit ${newestFirst[0]}`);
  expect(String(refused)).toContain("pack objects exceed 500 bytes in total");
  expect(asked).toEqual([3, 1]);
  // any other failure of a fetch is the log's failure, at once
  const down = { fetchObjects: async () => Promise.reject(new Error("503")) };
  await expect(readLog(down, newestFirst[0]!, 3)).rejects.toThrow("503");
});

test("files are read by their ids in batches: a batch too large is asked again in halves, and one file too large fails", async () => {
  const blobs = await Promise.all(
    [1, 2, 3, 4, 5].map(async (fill) => {
      const payload = new Uint8Array(100).fill(fill);
      return { oid: await hashObject("blob", payload), payload, type: "blob" as const };
    }),
  );
  const asked: number[] = [];
  // an answer holds at most two of them
  const transport = (most: number) => ({
    fetchObjects: async ({ wants }: { wants: string[] }) => {
      asked.push(wants.length);
      if (wants.length * 100 > most) throw new PackTooLargeError("too large");
      // a want that names no object of the remote is dropped, as Artifacts drops it
      return blobs.filter((blob) => wants.includes(blob.oid));
    },
  });
  const read = await readBlobs(transport(200), [...blobs.map((blob) => blob.oid), blobs[0]!.oid]);
  expect([...read.keys()]).toEqual(expect.arrayContaining(blobs.map((blob) => blob.oid)));
  expect(read.get(blobs[2]!.oid)).toEqual(blobs[2]!.payload);
  expect(asked).toEqual([5, 3, 2, 1, 2]);
  await expect(readBlobs(transport(50), [blobs[0]!.oid])).rejects.toThrow("too large");
  // all of them together pass what the caller takes
  await expect(
    readBlobs(transport(200), blobs.map((blob) => blob.oid), 300),
  ).rejects.toThrow("the files read pass 300 bytes");
  await expect(readBlobs(transport(200), ["c".repeat(40)])).rejects.toThrow(
    `the pack omitted the blob ${"c".repeat(40)}`,
  );
});
