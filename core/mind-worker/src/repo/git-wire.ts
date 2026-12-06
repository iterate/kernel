// Text content only; a submodule pointer (mode 160000) is carried through a manifest but has no blob.
import { deflate, Inflate } from "pako";
import {
  HttpAnswerError,
  httpFailureKind,
  retryPlatformFailures,
  UPSTREAM_ONCE,
} from "iterate/platform-retry";

export const ZERO_OID = "0".repeat(40);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

// Every tree object must be in `objects`. A submodule pointer is kept: a re-encoded tree must not
// drop it.
export type RepoManifest = Map<string, { oid: string; mode: string }>;

/** The most paths (files and folders) one commit's tree may hold. A tree names its subtrees by
 *  their ids, so a few small objects that each name the one below twice make 2^depth paths: a
 *  pulled pack is not trusted to be a tree somebody wrote. */
const MAX_TREE_PATHS = 200_000;

export function manifestOf(entries: TreeEntry[], objects: Map<string, RawGitObject>): RepoManifest {
  // Counted before anything is expanded, once for each distinct tree: the count of a tree named a
  // million times is read a million times, and its files are never listed.
  if (pathsUnder(entries, objects, new Map()) > MAX_TREE_PATHS)
    throw new Error(`the tree holds more than ${MAX_TREE_PATHS} paths`);
  const manifest: RepoManifest = new Map();
  const walk = (level: TreeEntry[], prefix: string) => {
    for (const entry of level) {
      const path = prefix + entry.name;
      if (entry.mode !== "40000") {
        manifest.set(path, { oid: entry.oid, mode: entry.mode });
        continue;
      }
      const tree = objects.get(entry.oid);
      if (tree?.type !== "tree")
        throw new Error(`the pack omitted the tree ${entry.oid} (${path}/)`);
      walk(parseTree(tree.payload), `${path}/`);
    }
  };
  walk(entries, "");
  return manifest;
}

/** How many paths `entries` hold, every folder and every file under them, stopping once past the
 *  limit. `counted` keeps each tree's own count by its id. A tree the pack omitted counts as one
 *  path: `manifestOf` names it when it gets there. */
function pathsUnder(
  entries: TreeEntry[],
  objects: Map<string, RawGitObject>,
  counted: Map<string, number>,
): number {
  let paths = 0;
  for (const entry of entries) {
    paths += 1;
    if (entry.mode === "40000") {
      let under = counted.get(entry.oid);
      if (under === undefined) {
        const tree = objects.get(entry.oid);
        // a tree inside itself has no end: an id is a hash, so only a made-up pack holds one
        counted.set(entry.oid, Infinity);
        under = tree?.type === "tree" ? pathsUnder(parseTree(tree.payload), objects, counted) : 0;
        counted.set(entry.oid, under);
      }
      paths += under;
    }
    if (paths > MAX_TREE_PATHS) return paths;
  }
  return paths;
}

// children before their parent
export async function treeObjectsOf(
  manifest: RepoManifest,
): Promise<{ rootOid: string; trees: { oid: string; payload: Uint8Array }[] }> {
  const directories = new Map<string, { files: TreeEntry[]; subdirectories: Set<string> }>();
  const directory = (path: string) => {
    let known = directories.get(path);
    if (!known) directories.set(path, (known = { files: [], subdirectories: new Set() }));
    return known;
  };
  directory("");
  for (const [path, entry] of manifest) {
    const segments = path.split("/");
    let parent = "";
    for (const segment of segments.slice(0, -1)) {
      directory(parent).subdirectories.add(segment);
      parent = parent === "" ? segment : `${parent}/${segment}`;
    }
    directory(parent).files.push({
      mode: entry.mode,
      name: segments[segments.length - 1]!,
      oid: entry.oid,
    });
  }
  const trees: { oid: string; payload: Uint8Array }[] = [];
  const encodeDirectory = async (path: string): Promise<string> => {
    const { files, subdirectories } = directory(path);
    const entries = [...files];
    for (const name of subdirectories)
      entries.push({
        mode: "40000",
        name,
        oid: await encodeDirectory(path === "" ? name : `${path}/${name}`),
      });
    const payload = encodeTree(entries);
    const oid = await hashObject("tree", payload);
    trees.push({ oid, payload });
    return oid;
  };
  return { rootOid: await encodeDirectory(""), trees };
}

export function parseCommit(payload: Uint8Array): {
  tree: string;
  parents: string[];
  author: { name: string; email: string };
  committer: { name: string; email: string };
  timestamp: number;
  message: string;
} {
  const text = textDecoder.decode(payload);
  const blank = text.indexOf("\n\n");
  const header = blank === -1 ? text : text.slice(0, blank);
  const message = blank === -1 ? "" : text.slice(blank + 2).replace(/\n$/, "");
  let tree = "";
  const parents: string[] = [];
  let author = { name: "", email: "" };
  let committer = { name: "", email: "" };
  let timestamp = 0;
  for (const line of header.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5);
    else if (line.startsWith("parent ")) parents.push(line.slice(7));
    else if (line.startsWith("author ")) {
      const stamp = /^author (.*) <([^>]*)> (\d+) [+-]\d{4}$/.exec(line);
      if (stamp) {
        author = { name: stamp[1]!, email: stamp[2]! };
        timestamp = Number(stamp[3]) * 1000;
      }
    } else if (line.startsWith("committer ")) {
      const stamp = /^committer (.*) <([^>]*)> \d+ [+-]\d{4}$/.exec(line);
      if (stamp) committer = { name: stamp[1]!, email: stamp[2]! };
    }
  }
  if (!tree) throw new Error("a commit without a tree header");
  return { tree, parents, author, committer, timestamp, message };
}

// Artifacts' endpoint ("gitty/1.0"), probed: `filter blob:none` is honoured (5 Dec 2026; `tree:0`
// answers 400), and a want may name any object, a blob too; wants for missing oids are silently
// dropped, so callers must verify receipt; packs may contain ofs- and ref-deltas against in-pack
// bases.

export type GitObjectType = "blob" | "commit" | "tree";

export interface RawGitObject {
  oid: string;
  payload: Uint8Array;
  type: GitObjectType;
}

const OBJECT_TYPE_CODES: Record<number, GitObjectType | "ofs-delta" | "ref-delta"> = {
  1: "commit",
  2: "tree",
  3: "blob",
  6: "ofs-delta",
  7: "ref-delta",
};
const CODE_BY_TYPE: Record<GitObjectType, number> = { blob: 3, commit: 1, tree: 2 };

function pktLine(line: string): Uint8Array {
  const payload = textEncoder.encode(`${line}\n`);
  return concat([textEncoder.encode((payload.length + 4).toString(16).padStart(4, "0")), payload]);
}

const FLUSH = textEncoder.encode("0000");
const DELIM = textEncoder.encode("0001");

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function* pktFrames(
  body: Uint8Array,
): Generator<{ kind: "delim" | "flush" | "line"; payload: Uint8Array }> {
  let cursor = 0;
  while (cursor + 4 <= body.length) {
    const header = textDecoder.decode(body.subarray(cursor, cursor + 4));
    if (header === "0000") {
      cursor += 4;
      yield { kind: "flush", payload: new Uint8Array(0) };
      continue;
    }
    if (header === "0001") {
      cursor += 4;
      yield { kind: "delim", payload: new Uint8Array(0) };
      continue;
    }
    const length = Number.parseInt(header, 16);
    if (Number.isNaN(length) || length < 4 || cursor + length > body.length) {
      throw new Error(`malformed pkt-line at byte ${cursor} (header ${JSON.stringify(header)})`);
    }
    yield { kind: "line", payload: body.subarray(cursor + 4, cursor + length) };
    cursor += length;
  }
  // read as complete, a truncated empty ref list would mean "unborn repo"
  if (cursor !== body.length)
    throw new Error(
      `truncated pkt-line stream: ${body.length - cursor} trailing byte(s) after byte ${cursor}`,
    );
}

function pktText(payload: Uint8Array): string {
  let end = payload.length;
  if (end > 0 && payload[end - 1] === 0x0a) end -= 1;
  return textDecoder.decode(payload.subarray(0, end));
}

export async function hashObject(type: GitObjectType, payload: Uint8Array): Promise<string> {
  const framed = concat([textEncoder.encode(`${type} ${payload.length}\0`), payload]);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", framed)));
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function fromHex(oid: string): Uint8Array {
  const out = new Uint8Array(oid.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(oid.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

export function parseTree(payload: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let cursor = 0;
  while (cursor < payload.length) {
    const space = payload.indexOf(0x20, cursor);
    const nul = payload.indexOf(0x00, space);
    if (space < 0 || nul < 0 || nul + 21 > payload.length) {
      throw new Error(`malformed tree entry at byte ${cursor}`);
    }
    const name = textDecoder.decode(payload.subarray(space + 1, nul));
    // What git itself refuses in a tree (its fsck): a commit made on top of such a tree would
    // write one that no git client checks out.
    if (!name || name === "." || name === ".." || name.includes("/") || /^\.git$/i.test(name))
      throw new Error(
        `a tree entry is named ${JSON.stringify(name)}: not "", ".", "..", ".git", and no "/"`,
      );
    entries.push({
      mode: textDecoder.decode(payload.subarray(cursor, space)),
      name,
      oid: toHex(payload.subarray(nul + 1, nul + 21)),
    });
    cursor = nul + 21;
  }
  return entries;
}

function encodeTree(entries: TreeEntry[]): Uint8Array {
  // git sorts tree entries as if directory names carried a trailing slash.
  const sortKey = (entry: TreeEntry) => (entry.mode === "40000" ? `${entry.name}/` : entry.name);
  const sorted = [...entries].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
  return concat(
    sorted.map((entry) =>
      concat([textEncoder.encode(`${entry.mode} ${entry.name}\0`), fromHex(entry.oid)]),
    ),
  );
}

export function encodeCommit(input: {
  author: { date: Date; email: string; name: string };
  committer: { email: string; name: string };
  message: string;
  parents: string[];
  tree: string;
}): Uint8Array {
  // A header line is `author <name> <<email>> <time>`: a line break in a name or an address ends
  // the header early (the real committer's line then reads as the message), and an angle bracket
  // moves where the address ends.
  for (const person of [input.author, input.committer])
    if (/[\0\r\n<>]/.test(person.name + person.email))
      throw new Error(
        "a commit's author is one line: a name and an address with no line break, < or >",
      );
  const at = `${Math.floor(input.author.date.getTime() / 1000)} +0000`;
  const lines = [
    `tree ${input.tree}`,
    ...input.parents.map((parent) => `parent ${parent}`),
    `author ${input.author.name} <${input.author.email}> ${at}`,
    `committer ${input.committer.name} <${input.committer.email}> ${at}`,
    "",
    input.message,
  ];
  return textEncoder.encode(lines.join("\n"));
}

// Stops once the output passes `declared`: an untrusted pack cannot make this isolate allocate more.
function inflateAt(
  pack: Uint8Array,
  offset: number,
  declared: number,
): { consumed: number; out: Uint8Array } {
  const inflator = new Inflate();
  const chunks: Uint8Array[] = [];
  let inflated = 0;
  inflator.onData = (chunk: Uint8Array) => {
    inflated += chunk.length;
    if (inflated > declared)
      throw new Error(`a pack entry inflates past its declared ${declared} byte(s)`);
    chunks.push(chunk);
  };
  inflator.onEnd = () => undefined;
  let pushed = 0;
  while (!inflator.ended && offset + pushed < pack.length) {
    const next = Math.min(offset + pushed + 65536, pack.length);
    inflator.push(pack.subarray(offset + pushed, next), false);
    pushed = next - offset;
    if (inflator.err !== 0) throw new Error(`zlib error in pack entry: ${inflator.msg}`);
  }
  if (!inflator.ended) throw new Error("truncated zlib stream in pack");
  // pako exposes no consumed-byte count; `strm.avail_in` is private, so assert its shape
  const strm = (inflator as unknown as { strm?: { avail_in?: number } }).strm;
  if (!strm || typeof strm.avail_in !== "number") {
    throw new Error("pako Inflate no longer exposes strm.avail_in — pack parsing cannot proceed");
  }
  return { consumed: pushed - strm.avail_in, out: concat(chunks) };
}

// `reserve` is told the result's size before it is allocated, and throws to refuse it.
function applyDelta(
  base: Uint8Array,
  program: Uint8Array,
  maxBytes?: number,
  reserve?: (resultSize: number) => void,
): Uint8Array {
  let cursor = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = program[cursor]!;
      cursor += 1;
      value |= (byte & 0x7f) << shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  const baseSize = varint();
  if (baseSize !== base.length) {
    throw new Error(
      `delta base size mismatch: program expects ${baseSize}, base is ${base.length}`,
    );
  }
  const resultSize = varint();
  if (maxBytes !== undefined && resultSize > maxBytes)
    throw new Error(`pack object exceeds ${maxBytes} bytes`);
  reserve?.(resultSize);
  const out = new Uint8Array(resultSize);
  let written = 0;
  while (cursor < program.length) {
    const op = program[cursor]!;
    cursor += 1;
    if (op & 0x80) {
      let copyOffset = 0;
      let copySize = 0;
      for (let bit = 0; bit < 4; bit++) {
        if (op & (1 << bit)) {
          copyOffset |= program[cursor]! << (8 * bit);
          cursor += 1;
        }
      }
      for (let bit = 0; bit < 3; bit++) {
        if (op & (0x10 << bit)) {
          copySize |= program[cursor]! << (8 * bit);
          cursor += 1;
        }
      }
      if (copySize === 0) copySize = 0x10000;
      if (copyOffset + copySize > base.length || written + copySize > resultSize) {
        throw new Error(
          `delta copy outside its base (offset ${copyOffset}, size ${copySize}, base ${base.length})`,
        );
      }
      out.set(base.subarray(copyOffset, copyOffset + copySize), written);
      written += copySize;
    } else if (op > 0) {
      out.set(program.subarray(cursor, cursor + op), written);
      cursor += op;
      written += op;
    } else {
      throw new Error("delta opcode 0 is reserved");
    }
  }
  if (written !== resultSize) {
    throw new Error(`delta produced ${written} bytes, expected ${resultSize}`);
  }
  return out;
}

/** A pack, or the answer that carried it, is larger than a mind reads at once. A read that asked
 *  for several commits may ask for fewer (`readLog` does); no other read gets smaller. */
export class PackTooLargeError extends Error {
  override name = "PackTooLargeError";
}

const packTotalExceeded = (maxTotalObjectBytes: number) =>
  new PackTooLargeError(
    `pack objects exceed ${maxTotalObjectBytes} bytes in total (${+(maxTotalObjectBytes / (1024 * 1024)).toFixed(1)} MiB)`,
  );

// Every returned oid is recomputed from the payload. `limits` bound an untrusted remote's pack.
export async function parsePack(
  pack: Uint8Array,
  limits: { maxObjectBytes?: number; maxTotalObjectBytes?: number } = {},
): Promise<RawGitObject[]> {
  const { maxObjectBytes, maxTotalObjectBytes = Infinity } = limits;
  if (pack.length < 32 || textDecoder.decode(pack.subarray(0, 4)) !== "PACK") {
    throw new Error("not a pack stream");
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-1",
      pack.subarray(0, pack.length - 20) as Uint8Array<ArrayBuffer>,
    ),
  );
  if (toHex(digest) !== toHex(pack.subarray(pack.length - 20))) {
    throw new Error("pack checksum mismatch");
  }
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const version = view.getUint32(4);
  if (version !== 2) throw new Error(`unsupported pack version ${version}`);
  const count = view.getUint32(8);

  // no delta resolution yet: deltas may reference entries in any order
  type Entry = {
    baseOffset?: number;
    baseOid?: string;
    offset: number;
    payload: Uint8Array;
    type?: GitObjectType;
  };
  const entries: Entry[] = [];
  const byEntryOffset = new Map<number, Entry>();
  let declaredBytes = 0;
  let cursor = 12;
  for (let index = 0; index < count; index++) {
    const entryOffset = cursor;
    let byte = pack[cursor]!;
    cursor += 1;
    const typeCode = (byte >> 4) & 0b111;
    let declaredSize = byte & 0b1111;
    let shift = 4;
    while (byte & 0x80) {
      byte = pack[cursor]!;
      cursor += 1;
      declaredSize |= (byte & 0x7f) << shift;
      shift += 7;
    }
    if (maxObjectBytes !== undefined && declaredSize > maxObjectBytes)
      throw new PackTooLargeError(`pack object exceeds ${maxObjectBytes} bytes`);
    declaredBytes += declaredSize;
    if (declaredBytes > maxTotalObjectBytes) throw packTotalExceeded(maxTotalObjectBytes);
    const kind = OBJECT_TYPE_CODES[typeCode];
    if (!kind) throw new Error(`unknown pack object type ${typeCode}`);
    const entry: Entry = { offset: entryOffset, payload: new Uint8Array(0) };
    if (kind === "ofs-delta") {
      let distanceByte = pack[cursor]!;
      cursor += 1;
      let distance = distanceByte & 0x7f;
      while (distanceByte & 0x80) {
        distanceByte = pack[cursor]!;
        cursor += 1;
        distance = ((distance + 1) << 7) | (distanceByte & 0x7f);
      }
      entry.baseOffset = entryOffset - distance;
    } else if (kind === "ref-delta") {
      entry.baseOid = toHex(pack.subarray(cursor, cursor + 20));
      cursor += 20;
    } else {
      entry.type = kind;
    }
    const inflated = inflateAt(pack, cursor, declaredSize);
    cursor += inflated.consumed;
    if (inflated.out.length !== declaredSize) {
      throw new Error(
        `pack entry at ${entryOffset} inflated to ${inflated.out.length} bytes, header declared ${declaredSize}`,
      );
    }
    entry.payload = inflated.out;
    entries.push(entry);
    byEntryOffset.set(entryOffset, entry);
  }
  if (cursor !== pack.length - 20) {
    throw new Error(`pack has trailing bytes: parsed to ${cursor}, trailer at ${pack.length - 20}`);
  }

  const resolved = new Map<Entry, { payload: Uint8Array; type: GitObjectType }>();
  const byOid = new Map<string, { payload: Uint8Array; type: GitObjectType }>();
  const resolving = new Set<Entry>();
  // a result's size is reserved from the total before it is allocated
  let deltaBytes = 0;
  const delta = (base: Uint8Array, program: Uint8Array): Uint8Array => {
    // What is left of the total is no object's own limit: a result past it is named as the total.
    const left = maxTotalObjectBytes - declaredBytes - deltaBytes;
    const out = applyDelta(base, program, maxObjectBytes, (resultSize) => {
      if (resultSize > left) throw packTotalExceeded(maxTotalObjectBytes);
    });
    deltaBytes += out.byteLength;
    return out;
  };
  const resolve = (entry: Entry): { payload: Uint8Array; type: GitObjectType } => {
    const done = resolved.get(entry);
    if (done) return done;
    if (resolving.has(entry)) throw new Error("delta cycle in pack");
    resolving.add(entry);
    try {
      let out: { payload: Uint8Array; type: GitObjectType };
      if (entry.type) {
        out = { payload: entry.payload, type: entry.type };
      } else if (entry.baseOffset !== undefined) {
        const base = byEntryOffset.get(entry.baseOffset);
        if (!base) {
          throw new Error(`ofs-delta base at ${entry.baseOffset} not in pack`);
        }
        const baseResolved = resolve(base);
        out = { payload: delta(baseResolved.payload, entry.payload), type: baseResolved.type };
      } else {
        const base = byOid.get(entry.baseOid!);
        if (!base) {
          // retried: a later pass may have hashed this base by then
          throw new Error(`thin pack: ref-delta base ${entry.baseOid} not in pack`);
        }
        out = { payload: delta(base.payload, entry.payload), type: base.type };
      }
      resolved.set(entry, out);
      return out;
    } finally {
      resolving.delete(entry);
    }
  };
  // a ref-delta may target another delta's result, so deltas are swept in passes
  const objects: RawGitObject[] = [];
  let resolvedBytes = 0;
  const emit = async (entry: Entry) => {
    const out = resolve(entry);
    resolvedBytes += out.payload.byteLength;
    if (resolvedBytes > maxTotalObjectBytes) throw packTotalExceeded(maxTotalObjectBytes);
    const oid = await hashObject(out.type, out.payload);
    byOid.set(oid, out);
    objects.push({ oid, ...out });
  };
  for (const entry of entries) if (entry.type) await emit(entry);
  let pending = entries.filter((entry) => !entry.type);
  while (pending.length > 0) {
    const next: Entry[] = [];
    for (const entry of pending) {
      try {
        await emit(entry);
      } catch (error) {
        if (String(error).includes("thin pack")) next.push(entry);
        else throw error;
      }
    }
    if (next.length === pending.length) {
      throw new Error(`thin pack: ${next.length} delta(s) reference bases outside the pack`);
    }
    pending = next;
  }
  return objects;
}

export async function buildPack(
  objects: { payload: Uint8Array; type: GitObjectType }[],
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(12);
  header.set(textEncoder.encode("PACK"), 0);
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, objects.length);
  parts.push(header);
  for (const object of objects) {
    const bytes: number[] = [];
    let size = object.payload.length;
    let first = (CODE_BY_TYPE[object.type] << 4) | (size & 0x0f);
    size >>= 4;
    while (size > 0) {
      bytes.push(first | 0x80);
      first = size & 0x7f;
      size >>= 7;
    }
    bytes.push(first);
    parts.push(Uint8Array.from(bytes));
    parts.push(deflate(object.payload));
  }
  const body = concat(parts);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", body));
  return concat([body, digest]);
}

/** `blob:none`: the commits and trees, and no file's bytes. */
export type FetchFilter = "blob:none";

function encodeFetchRequest(input: {
  deepen?: number;
  wants: string[];
  haves?: string[];
  filter?: FetchFilter;
}): Uint8Array<ArrayBuffer> {
  const parts = [pktLine("command=fetch"), DELIM];
  for (const want of input.wants) parts.push(pktLine(`want ${want}`));
  for (const have of input.haves || []) parts.push(pktLine(`have ${have}`));
  if (input.deepen !== undefined) parts.push(pktLine(`deepen ${input.deepen}`));
  if (input.filter) parts.push(pktLine(`filter ${input.filter}`));
  parts.push(pktLine("no-progress"));
  parts.push(pktLine("done"));
  parts.push(FLUSH);
  return concat(parts);
}

function encodeLsRefsRequest(prefixes: string[]): Uint8Array<ArrayBuffer> {
  const parts = [pktLine("command=ls-refs"), DELIM, pktLine("peel")];
  for (const prefix of prefixes) parts.push(pktLine(`ref-prefix ${prefix}`));
  parts.push(FLUSH);
  return concat(parts);
}

function parseLsRefs(body: Uint8Array) {
  const refs: { name: string; oid: string }[] = [];
  for (const frame of pktFrames(body)) {
    if (frame.kind !== "line") continue;
    const [oid, name] = pktText(frame.payload).split(" ");
    if (!oid || !name) continue;
    refs.push({ name, oid });
  }
  return refs;
}

// sideband channel 1 after the `packfile` marker; channel 3 is a fatal from the server
function demuxFetchResponse(body: Uint8Array): Uint8Array {
  const packChunks: Uint8Array[] = [];
  let inPack = false;
  for (const frame of pktFrames(body)) {
    if (frame.kind !== "line") continue;
    if (inPack) {
      const channel = frame.payload[0];
      if (channel === 1) packChunks.push(frame.payload.subarray(1));
      else if (channel === 3) {
        throw new Error(`fetch failed: ${textDecoder.decode(frame.payload.subarray(1)).trim()}`);
      }
      continue;
    }
    if (pktText(frame.payload) === "packfile") inPack = true;
  }
  return concat(packChunks);
}

/** `demuxFetchResponse` for an answer that is never whole in memory: the pack's bytes leave as
 *  their frames arrive. An answer that ends inside a frame, or with no pack, fails the stream. */
function packOfFetchAnswer(): TransformStream<Uint8Array, Uint8Array> {
  let held: Uint8Array = new Uint8Array(0);
  let inPack = false;
  return new TransformStream({
    transform(chunk, controller) {
      held = held.length > 0 ? concat([held, chunk]) : chunk;
      let cursor = 0;
      while (cursor + 4 <= held.length) {
        const header = textDecoder.decode(held.subarray(cursor, cursor + 4));
        if (header === "0000" || header === "0001") {
          cursor += 4;
          continue;
        }
        const length = Number.parseInt(header, 16);
        if (Number.isNaN(length) || length < 4)
          throw new Error(`malformed pkt-line (header ${JSON.stringify(header)})`);
        if (cursor + length > held.length) break;
        const payload = held.subarray(cursor + 4, cursor + length);
        cursor += length;
        if (!inPack) inPack = pktText(payload) === "packfile";
        else if (payload[0] === 1) controller.enqueue(payload.slice(1));
        else if (payload[0] === 3)
          throw new Error(`fetch failed: ${textDecoder.decode(payload.subarray(1)).trim()}`);
      }
      held = held.slice(cursor);
    },
    flush() {
      if (held.length > 0)
        throw new Error(`truncated pkt-line stream: ${held.length} trailing byte(s)`);
      if (!inPack) throw new Error("fetch failed: the remote sent no pack");
    },
  });
}

function encodeReceivePackRequest(input: {
  newOid: string;
  oldOid: string;
  pack: Uint8Array;
  ref: string;
}): Uint8Array<ArrayBuffer> {
  const update = `${input.oldOid} ${input.newOid} ${input.ref}\0report-status side-band-64k agent=iterate-repos/1`;
  return concat([pktLine(update), FLUSH, input.pack]);
}

// null only on proof the server moved the ref: `unpack ok` and `ok <ref>`
function pushRefused(body: Uint8Array, expectedRef: string): string | null {
  // sidebanded (channel 1 wraps an inner pkt stream) or plain; channel 3 carries fatal detail
  const frames = [...pktFrames(body)].filter((frame) => frame.kind === "line");
  const first = frames[0]?.payload ?? new Uint8Array(0);
  const notes: string[] = [];
  let report: Uint8Array;
  if (first.length > 0 && (first[0] === 1 || first[0] === 2 || first[0] === 3)) {
    for (const frame of frames) {
      if (frame.payload[0] === 3) {
        notes.push(textDecoder.decode(frame.payload.subarray(1)).trim());
      }
    }
    report = concat(
      frames.filter((frame) => frame.payload[0] === 1).map((frame) => frame.payload.subarray(1)),
    );
  } else {
    report = body;
  }
  let unpackLine: string | undefined;
  let expectedRefOk = false;
  let expectedRefNg: string | undefined;
  for (const frame of pktFrames(report)) {
    if (frame.kind !== "line") continue;
    const line = pktText(frame.payload);
    if (line.startsWith("unpack ")) unpackLine = line;
    else if (line === `ok ${expectedRef}`) expectedRefOk = true;
    else if (line.startsWith(`ng ${expectedRef} `)) {
      expectedRefNg = line.slice(`ng ${expectedRef} `.length);
    } else if (line.startsWith("ok ") || line.startsWith("ng ")) {
      notes.push(`unexpected ref in report: ${line}`);
    }
  }
  if (unpackLine && unpackLine !== "unpack ok") return unpackLine;
  // oxlint-disable-next-line iterate/simple-truthiness-check -- an empty-string `ng` reason (`ng <ref> ` with no message) is still a refusal to surface, distinct from undefined (no ng line for the ref)
  if (expectedRefNg !== undefined) return expectedRefNg;
  if (unpackLine === "unpack ok" && expectedRefOk) return null;
  notes.push(expectedRefOk ? "ok without unpack status" : `no status line for ${expectedRef}`);
  return notes.join("; ");
}

// The userinfo leaves the URL and becomes a Basic credential, as git and curl send it. It may be raw:
// a secret placeholder has slashes and quotes no URL parser takes in userinfo.
export function gitRemoteOf(remote: string): {
  url: string;
  authorization: string | null;
  userinfo: { user: string; password: string } | null;
} {
  // Never the input itself: a URL that did not parse may hide a credential anywhere in it.
  const refusal = () => new Error("not an http(s) git URL (https://host/owner/repo.git)");
  const match = /^(https?:\/\/)(?:(.*)@)?([^@/?#]+)(\/[^?#]*)?$/.exec(remote);
  if (!match) throw refusal();
  const [, scheme, userinfo, host, path = ""] = match;
  let url: URL;
  try {
    url = new URL(`${scheme}${host}${path}`);
  } catch {
    throw refusal();
  }
  if (!url.hostname) throw refusal();
  const clean = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  if (!userinfo) return { url: clean, authorization: null, userinfo: null };
  const colon = userinfo.indexOf(":");
  const user = decodeUserinfo(colon === -1 ? userinfo : userinfo.slice(0, colon));
  const password = decodeUserinfo(colon === -1 ? "" : userinfo.slice(colon + 1));
  return {
    url: clean,
    authorization: basicAuthorization(`${user}:${password}`),
    userinfo: { user, password },
  };
}

// UTF-8 first, as git and curl send userinfo
export function basicAuthorization(credential: string): string {
  return `Basic ${btoa(String.fromCharCode(...textEncoder.encode(credential)))}`;
}

/** What a caller reads when a remote's answer is over the cap. It keeps the words of the first
 *  message ("answered more than 16777216 bytes"), which callers and counts match. The answer is a
 *  pack of the repo's files, so nothing that a script cuts from its own result makes it smaller:
 *  17 failed runs of 30 Nov 2026 on iterate's own mind were retries of such a read. */
const packTooLarge = (service: string, remote: string, maxBytes: number) =>
  `${service} for ${remote} answered more than ${maxBytes} bytes: the repo's pack is larger than a mind reads in one answer (${maxBytes / (1024 * 1024)} MiB). No change to your script makes this read smaller, and the same call fails again: read this repo with git itself (a clone), not through \`itx.repos\``;

async function readCapped(
  response: Response,
  maxBytes: number,
  tooLarge: Error | string = `the remote answered more than ${maxBytes} bytes`,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(chunks);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw typeof tooLarge === "string" ? new Error(tooLarge) : tooLarge;
    }
    chunks.push(value);
  }
}

function decodeUserinfo(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

// so no credential in it is ever echoed, whatever the scheme or its case
export function redactRemote(remote: string): string {
  return remote
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)?[\s\S]*@(?=[^@]*$)/i, "$1")
    .replace(/[?#][\s\S]*$/, "");
}

// A pack stops at commits the client already has: a parent outside it counts when it is the target.
export function commitReaches(
  objects: Map<string, RawGitObject>,
  from: string,
  target: string,
): boolean {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const oid = queue.pop()!;
    if (oid === target) return true;
    if (seen.has(oid)) continue;
    seen.add(oid);
    const commit = objects.get(oid);
    if (commit?.type === "commit") queue.push(...parseCommit(commit.payload).parents);
  }
  return false;
}

// a pack is buffered and parsed in this isolate (128 MiB), a few times over during a pull
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
// A request that never answers would hold the repo facet until its 60 s watchdog restarts it.
const GIT_REQUEST_TIMEOUT_MS = 20_000;

class GitRequestTimeout extends Error {
  override name = "GitRequestTimeout";
}
export const MAX_INFLATED_BYTES = 24 * 1024 * 1024;

export type GitLogCommit = ReturnType<typeof parseCommit> & { oid: string };

// A log's first page asks for this many commits, and each next page for twice the last.
const LOG_FIRST_PAGE = 32;

/** The newest `limit` commits from `tip`, each step to the commit's first parent. A fetch brings
 *  no file (`blob:none`), but each commit's trees, so one fetch of a long log of a large tree may
 *  still pass the pack's bound. So the log is read in pages: a page that is too large is asked
 *  again at half its size, and no later page is larger. Only a page of one commit that is too
 *  large fails: that commit's own trees pass the bound. */
export async function readLog(
  transport: {
    fetchObjects: (request: {
      deepen: number;
      wants: string[];
      filter: FetchFilter;
    }) => Promise<RawGitObject[]>;
  },
  tip: string,
  limit: number,
): Promise<GitLogCommit[]> {
  const commits: GitLogCommit[] = [];
  let oid: string | undefined = tip;
  let page = LOG_FIRST_PAGE;
  let grows = true;
  while (oid && commits.length < limit) {
    const deepen = Math.min(page, limit - commits.length);
    let fetched: RawGitObject[];
    try {
      fetched = await transport.fetchObjects({ wants: [oid], deepen, filter: "blob:none" });
    } catch (error) {
      if (!(error instanceof PackTooLargeError)) throw error;
      if (deepen === 1)
        throw new PackTooLargeError(
          `the log stops at commit ${oid}, whose own trees are too large to read: ${error.message}`,
        );
      page = Math.floor(deepen / 2);
      grows = false;
      continue;
    }
    const objects = new Map(fetched.map((object) => [object.oid, object]));
    const pageEnd = commits.length + deepen;
    while (oid && commits.length < pageEnd) {
      const commit = objects.get(oid);
      // the remote has no such commit (a `from` that it does not hold): the log ends here
      if (commit?.type !== "commit") return commits;
      const parsed = parseCommit(commit.payload);
      commits.push({ oid, ...parsed });
      oid = parsed.parents[0];
    }
    if (grows) page *= 2;
  }
  return commits;
}

/** The blobs `oids`, each by its id, in as few fetches as the pack's bound lets: a batch that is
 *  too large is asked again in halves. A blob that alone passes the bound fails the read, and so
 *  do blobs that pass `maxTotalBytes` together. */
export async function readBlobs(
  transport: { fetchObjects: (request: { wants: string[] }) => Promise<RawGitObject[]> },
  oids: string[],
  maxTotalBytes = Infinity,
): Promise<Map<string, Uint8Array>> {
  const blobs = new Map<string, Uint8Array>();
  let total = 0;
  const read = async (batch: string[]): Promise<void> => {
    let fetched: RawGitObject[];
    try {
      fetched = await transport.fetchObjects({ wants: batch });
    } catch (error) {
      if (!(error instanceof PackTooLargeError) || batch.length === 1) throw error;
      const half = Math.ceil(batch.length / 2);
      await read(batch.slice(0, half));
      await read(batch.slice(half));
      return;
    }
    const wanted = new Set(batch);
    for (const object of fetched)
      if (object.type === "blob" && wanted.has(object.oid) && !blobs.has(object.oid)) {
        blobs.set(object.oid, object.payload);
        total += object.payload.byteLength;
      }
    if (total > maxTotalBytes)
      throw new PackTooLargeError(
        `the files read pass ${maxTotalBytes} bytes (${+(maxTotalBytes / (1024 * 1024)).toFixed(1)} MiB)`,
      );
    const missing = batch.find((oid) => !blobs.has(oid));
    if (missing) throw new Error(`repo: the pack omitted the blob ${missing}`);
  };
  const unique = [...new Set(oids)];
  for (let at = 0; at < unique.length; at += BLOBS_PER_FETCH)
    await read(unique.slice(at, at + BLOBS_PER_FETCH));
  return blobs;
}
// a want line is 50 bytes: a batch is a small request
const BLOBS_PER_FETCH = 2_000;

// Artifacts answers a git request 5xx now and then: a `git-upload-pack` only reads, so it is sent once
// more. A `git-receive-pack` is a push, never sent twice: the caller reads the tip again and decides.
/** Whether `fetch` of a v2 advertisement offers `filter`. A server that does not refuses a fetch
 *  that sends one. */
function offersFilter(advertisement: Uint8Array): boolean {
  for (const frame of pktFrames(advertisement)) {
    if (frame.kind !== "line") continue;
    const line = pktText(frame.payload);
    if (line.startsWith("fetch=")) return line.slice("fetch=".length).split(" ").includes("filter");
  }
  return false;
}

// `filterIfOffered`: a remote that is not Artifacts is sent a filter only when it offers one; with
// none it sends the whole objects, as a fetch with no filter does.
export function createGitWireTransport(input: {
  remote: string;
  authorization: string | null;
  fetch?: (request: Request) => Promise<Response>;
  filterIfOffered?: boolean;
}) {
  const send = async (service: string, body: BodyInit, signal: AbortSignal): Promise<Response> => {
    const headers = new Headers({
      "content-type": `application/x-${service}-request`,
      "git-protocol": "version=2",
      "user-agent": "git/2.45.0 (iterate-repos)",
    });
    if (input.authorization) headers.set("authorization", input.authorization);
    const request = new Request(`${input.remote}/${service}`, {
      body,
      headers,
      method: "POST",
      // node sends no stream without it; workerd does not read it
      ...(body instanceof ReadableStream && { duplex: "half" }),
    });
    // an AbortSignal cannot cross Workers RPC, so only the isolate's own fetch takes one
    const response = await (input.fetch ? input.fetch(request) : fetch(request, { signal }));
    if (response.ok) return response;
    // an unread body keeps its connection
    const why = await readCapped(response, 4_096).catch(() => new Uint8Array());
    const text = textDecoder.decode(why.subarray(0, 200)).trim();
    throw new HttpAnswerError(
      `${service} responded ${response.status} for ${input.remote}${text ? `: ${text}` : ""}`,
      response,
    );
  };
  /** Ends a request that answers nothing for GIT_REQUEST_TIMEOUT_MS. `moved` starts the time
   *  again: a body that is sent as a stream calls it at each part. */
  const inTime = <T>(
    service: string,
    work: (signal: AbortSignal, moved: () => void) => Promise<T>,
  ): Promise<T> => {
    const abandoned = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let moved!: () => void;
    let done = false;
    const timedOut = new Promise<never>((_, reject) => {
      moved = () => {
        clearTimeout(timer);
        if (done) return;
        timer = setTimeout(() => {
          abandoned.abort();
          reject(
            new GitRequestTimeout(
              `${service} for ${input.remote} answered nothing in ${GIT_REQUEST_TIMEOUT_MS / 1000} s`,
            ),
          );
        }, GIT_REQUEST_TIMEOUT_MS);
      };
    });
    moved();
    return Promise.race([work(abandoned.signal, moved), timedOut]).finally(() => {
      done = true;
      clearTimeout(timer);
    });
  };
  const retried = <T>(service: string, attempt: () => Promise<T>): Promise<T> =>
    retryPlatformFailures(attempt, {
      area: "repo",
      schedule: UPSTREAM_ONCE,
      idempotent: service === "git-upload-pack",
      kind: (error) => (error instanceof GitRequestTimeout ? "disconnected" : httpFailureKind(error)),
      describe: (error) => ({
        name: service,
        status: error instanceof HttpAnswerError ? error.status : "network",
        remote: input.remote,
      }),
    });
  const answerOf = async (response: Response, service: string): Promise<Uint8Array> =>
    readCapped(
      response,
      MAX_RESPONSE_BYTES,
      new PackTooLargeError(packTooLarge(service, input.remote, MAX_RESPONSE_BYTES)),
    );
  const post = (service: string, body: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
    retried(service, () =>
      inTime(service, async (signal) => answerOf(await send(service, body, signal), service)),
    );
  let filterOffered: Promise<boolean> | undefined;
  const readFilterOffered = async (): Promise<boolean> => {
    const headers = new Headers({
      "git-protocol": "version=2",
      "user-agent": "git/2.45.0 (iterate-repos)",
    });
    if (input.authorization) headers.set("authorization", input.authorization);
    const request = new Request(`${input.remote}/info/refs?service=git-upload-pack`, { headers });
    const response = await (input.fetch ? input.fetch(request) : fetch(request));
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    return offersFilter(await readCapped(response, 65_536));
  };
  return {
    fetchObjects: async (request: {
      deepen?: number;
      wants: string[];
      filter?: FetchFilter;
    }): Promise<RawGitObject[]> => {
      if (request.filter && input.filterIfOffered) {
        filterOffered ??= readFilterOffered();
        if (!(await filterOffered)) request = { ...request, filter: undefined };
      }
      return parsePack(
        demuxFetchResponse(await post("git-upload-pack", encodeFetchRequest(request))),
        { maxObjectBytes: MAX_INFLATED_BYTES, maxTotalObjectBytes: MAX_INFLATED_BYTES },
      );
    },
    fetchPack: async (request: { wants: string[]; haves: string[] }): Promise<Uint8Array> =>
      demuxFetchResponse(await post("git-upload-pack", encodeFetchRequest(request))),
    /** The same pack, never whole in memory, so no bound of an answer applies to it: for a pack
     *  that goes on to another remote unread (`push`). Only the wait for the answer's start is
     *  timed here and tried again; whoever reads the stream times the rest. */
    fetchPackStream: async (request: {
      wants: string[];
      haves: string[];
    }): Promise<ReadableStream<Uint8Array>> => {
      const response = await retried("git-upload-pack", () =>
        inTime("git-upload-pack", (signal) =>
          send("git-upload-pack", encodeFetchRequest(request), signal),
        ),
      );
      return (response.body || new Blob([]).stream()).pipeThrough(packOfFetchAnswer());
    },
    tipOf: async (ref: string): Promise<string | undefined> =>
      parseLsRefs(await post("git-upload-pack", encodeLsRefsRequest([ref]))).find(
        (entry) => entry.name === ref,
      )?.oid,
    /** Every ref whose name starts with `prefix`, each with its commit: `refs/heads/` asks for the
     *  branches. */
    refsUnder: async (prefix: string): Promise<{ name: string; oid: string }[]> =>
      parseLsRefs(await post("git-upload-pack", encodeLsRefsRequest([prefix]))).filter((entry) =>
        entry.name.startsWith(prefix),
      ),
    /** A pack that is a stream is sent as it comes, once: its request ends when no part of it
     *  moved, and then no answer came, for GIT_REQUEST_TIMEOUT_MS. */
    push: async (request: {
      newOid: string;
      oldOid: string;
      pack: Uint8Array | ReadableStream<Uint8Array>;
      ref: string;
    }): Promise<string | null> => {
      const { pack } = request;
      const service = "git-receive-pack";
      if (pack instanceof Uint8Array)
        return pushRefused(
          await post(service, encodeReceivePackRequest({ ...request, pack })),
          request.ref,
        );
      const head = encodeReceivePackRequest({ ...request, pack: new Uint8Array(0) });
      const answer = await inTime(service, async (signal, moved) => {
        const body = pack.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            start: (controller) => controller.enqueue(head),
            transform(part, controller) {
              moved();
              controller.enqueue(part);
            },
          }),
        );
        return answerOf(await send(service, body, signal), service);
      });
      return pushRefused(answer, request.ref);
    },
  };
}
