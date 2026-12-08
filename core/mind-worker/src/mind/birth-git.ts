import { inflateSync } from "node:zlib";
import { bytesToBase64 } from "iterate/lib";
import type { SourceFiles } from "iterate/publication-check";

const enc = new TextEncoder();
const dec = new TextDecoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const FLUSH = enc.encode("0000");
const DELIM = enc.encode("0001");
const MAX_PACK_BYTES = 24 * 1024 * 1024;
const OBJECT_TYPES: Record<number, "commit" | "tree" | "blob" | "ofs-delta" | "ref-delta"> = {
  1: "commit",
  2: "tree",
  3: "blob",
  6: "ofs-delta",
  7: "ref-delta",
};

type Fetch = (request: Request) => Promise<Response>;
type GitObject = { oid: string; type: "commit" | "tree" | "blob"; payload: Uint8Array };

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function pktLine(line: string): Uint8Array {
  const payload = enc.encode(`${line}\n`);
  return concat([enc.encode((payload.length + 4).toString(16).padStart(4, "0")), payload]);
}

function* pktFrames(body: Uint8Array): Generator<{ kind: "delim" | "flush" | "line"; payload: Uint8Array }> {
  for (let i = 0; i + 4 <= body.length; ) {
    const header = dec.decode(body.subarray(i, i + 4));
    if (header === "0000" || header === "0001") {
      i += 4;
      yield { kind: header === "0000" ? "flush" : "delim", payload: new Uint8Array(0) };
      continue;
    }
    const len = Number.parseInt(header, 16);
    if (Number.isNaN(len) || len < 4 || i + len > body.length)
      throw new Error(`birth-git: malformed pkt-line at ${i}`);
    yield { kind: "line", payload: body.subarray(i + 4, i + len) };
    i += len;
  }
}

function pktText(payload: Uint8Array): string {
  const end = payload.length > 0 && payload[payload.length - 1] === 0x0a ? payload.length - 1 : payload.length;
  return dec.decode(payload.subarray(0, end));
}

function remoteOf(origin: string): { url: string; authorization: string | null } {
  const parsed = new URL(origin);
  const authorization =
    parsed.username || parsed.password
      ? `Basic ${btoa(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`)}`
      : null;
  parsed.username = "";
  parsed.password = "";
  return { url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`, authorization };
}

async function uploadPack(origin: string, body: Uint8Array<ArrayBuffer>, doFetch: Fetch): Promise<Uint8Array> {
  const { url, authorization } = remoteOf(origin);
  const headers = new Headers({
    "content-type": "application/x-git-upload-pack-request",
    "git-protocol": "version=2",
    "user-agent": "git/2.45.0 (iterate-birth)",
  });
  if (authorization) headers.set("authorization", authorization);
  const res = await doFetch(new Request(`${url}/git-upload-pack`, { method: "POST", headers, body }));
  if (!res.ok) throw new Error(`birth-git: upload-pack answered ${res.status} for ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_PACK_BYTES) throw new Error(`birth-git: pack from ${url} exceeds ${MAX_PACK_BYTES} bytes`);
  return bytes;
}

function demuxPack(body: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let inPack = false;
  for (const frame of pktFrames(body)) {
    if (frame.kind !== "line") continue;
    if (!inPack) {
      if (pktText(frame.payload) === "packfile") inPack = true;
      continue;
    }
    const ch = frame.payload[0];
    if (ch === 1) chunks.push(frame.payload.subarray(1));
    else if (ch === 3) throw new Error(`birth-git: ${dec.decode(frame.payload.subarray(1)).trim()}`);
  }
  return concat(chunks);
}

function applyDelta(base: Uint8Array, program: Uint8Array): Uint8Array {
  let i = 0;
  const varint = () => {
    let val = 0;
    let shift = 0;
    let b: number;
    do {
      b = program[i++]!;
      val |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    return val;
  };
  const baseSize = varint();
  if (baseSize !== base.length) throw new Error("birth-git: delta base size mismatch");
  const resultSize = varint();
  if (resultSize > MAX_PACK_BYTES) throw new Error("birth-git: delta exceeds limit");
  const out = new Uint8Array(resultSize);
  let written = 0;
  while (i < program.length) {
    const op = program[i++]!;
    if (op & 0x80) {
      let off = 0;
      let size = 0;
      for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) off |= program[i++]! << (8 * bit);
      for (let bit = 0; bit < 3; bit++) if (op & (0x10 << bit)) size |= program[i++]! << (8 * bit);
      if (size === 0) size = 0x10000;
      out.set(base.subarray(off, off + size), written);
      written += size;
    } else if (op > 0) {
      out.set(program.subarray(i, i + op), written);
      i += op;
      written += op;
    } else {
      throw new Error("birth-git: invalid delta op 0");
    }
  }
  if (written !== resultSize) throw new Error("birth-git: delta size mismatch");
  return out;
}

async function hashObject(type: "commit" | "tree" | "blob", payload: Uint8Array): Promise<string> {
  const framed = concat([enc.encode(`${type} ${payload.length}\0`), payload]);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", framed)));
}

async function parsePack(pack: Uint8Array): Promise<Map<string, GitObject>> {
  if (pack.length < 32 || dec.decode(pack.subarray(0, 4)) !== "PACK")
    throw new Error("birth-git: invalid packfile header");
  const count = new DataView(pack.buffer, pack.byteOffset, pack.byteLength).getUint32(8);
  type Entry = {
    offset: number;
    type?: "commit" | "tree" | "blob";
    baseOffset?: number;
    baseOid?: string;
    data: Uint8Array;
  };
  const entries: Entry[] = [];
  let cursor = 12;
  const end = pack.length - 20;
  let total = 0;
  for (let n = 0; n < count; n++) {
    const offset = cursor;
    let b = pack[cursor++]!;
    const kind = OBJECT_TYPES[(b >> 4) & 7];
    if (!kind) throw new Error(`birth-git: unsupported pack object type ${(b >> 4) & 7}`);
    while (b & 0x80) b = pack[cursor++]!;
    let baseOffset: number | undefined;
    let baseOid: string | undefined;
    if (kind === "ofs-delta") {
      let c = pack[cursor++]!;
      let back = c & 0x7f;
      while (c & 0x80) {
        c = pack[cursor++]!;
        back = ((back + 1) << 7) | (c & 0x7f);
      }
      baseOffset = offset - back;
    } else if (kind === "ref-delta") {
      baseOid = toHex(pack.subarray(cursor, cursor + 20));
      cursor += 20;
    }
    const inflated = inflateSync(pack.subarray(cursor, end), { info: true, maxOutputLength: Math.max(1, MAX_PACK_BYTES - total) }) as unknown as {
      buffer: Uint8Array;
      engine: { bytesWritten: number };
    };
    cursor += inflated.engine.bytesWritten;
    total += inflated.buffer.byteLength;
    if (total > MAX_PACK_BYTES) throw new Error("birth-git: inflated pack exceeds limit");
    entries.push({
      offset,
      type: kind === "ofs-delta" || kind === "ref-delta" ? undefined : kind,
      baseOffset,
      baseOid,
      data: new Uint8Array(inflated.buffer),
    });
  }
  const byOffset = new Map<number, GitObject>();
  const byOid = new Map<string, GitObject>();
  const emit = async (entry: Entry): Promise<boolean> => {
    let type = entry.type;
    let payload = entry.data;
    if (!type) {
      const base = entry.baseOffset !== undefined ? byOffset.get(entry.baseOffset) : byOid.get(entry.baseOid!);
      if (!base) return false;
      type = base.type;
      payload = applyDelta(base.payload, entry.data);
    }
    const oid = await hashObject(type, payload);
    const obj: GitObject = { oid, type, payload };
    byOffset.set(entry.offset, obj);
    byOid.set(oid, obj);
    return true;
  };
  let pending = entries;
  while (pending.length > 0) {
    const next: Entry[] = [];
    for (const e of pending) if (!(await emit(e))) next.push(e);
    if (next.length === pending.length) throw new Error("birth-git: unresolved delta base in pack");
    pending = next;
  }
  return byOid;
}

function parseTree(payload: Uint8Array): { mode: string; name: string; oid: string }[] {
  const entries: { mode: string; name: string; oid: string }[] = [];
  for (let i = 0; i < payload.length; ) {
    const space = payload.indexOf(0x20, i);
    const nul = payload.indexOf(0x00, space);
    if (space < 0 || nul < 0 || nul + 21 > payload.length) throw new Error("birth-git: malformed tree");
    entries.push({
      mode: dec.decode(payload.subarray(i, space)),
      name: dec.decode(payload.subarray(space + 1, nul)),
      oid: toHex(payload.subarray(nul + 1, nul + 21)),
    });
    i = nul + 21;
  }
  return entries;
}

function fileValue(bytes: Uint8Array): string | { base64: string } {
  if (!bytes.includes(0)) {
    try {
      return strictUtf8.decode(bytes);
    } catch {}
  }
  return { base64: bytesToBase64(bytes) };
}

function isNonImportablePackage(content: unknown): boolean {
  if (typeof content !== "string" || !content.includes('"importable"')) return false;
  try {
    return (JSON.parse(content) as { iterate?: { importable?: unknown } })?.iterate?.importable === false;
  } catch {
    return false;
  }
}

/** A repo that a birth names with no ref is taken at its origin's `release`, what the origin gives
 *  every other mind, and at its `main` while the origin has no release. */
const BIRTH_REFS = ["refs/heads/release", "refs/heads/main"];

export async function fetchGitTip(origin: string, ref: string | undefined, doFetch: Fetch): Promise<string | null> {
  if (ref && /^[a-f0-9]{40}$/.test(ref)) return ref;
  const wanted = ref ? [ref] : BIRTH_REFS;
  const body = concat([pktLine("command=ls-refs"), DELIM, pktLine("peel"), ...wanted.map((name) => pktLine(`ref-prefix ${name}`)), FLUSH]);
  const tips = new Map<string, string>();
  for (const frame of pktFrames(await uploadPack(origin, body, doFetch))) {
    if (frame.kind !== "line") continue;
    const [oid, name] = pktText(frame.payload).split(" ");
    if (name && oid && /^[a-f0-9]{40}$/.test(oid)) tips.set(name, oid);
  }
  const taken = wanted.find((name) => tips.has(name));
  if (taken && taken !== wanted[0]) console.info({ event: "birth.no-release", origin, taken });
  return taken ? tips.get(taken)! : null;
}

export async function fetchGitFiles(
  origin: string,
  commitOid: string,
  forImporter: boolean,
  doFetch: Fetch,
): Promise<SourceFiles> {
  const req = concat([
    pktLine("command=fetch"),
    DELIM,
    pktLine(`want ${commitOid}`),
    pktLine("deepen 1"),
    pktLine("no-progress"),
    pktLine("done"),
    FLUSH,
  ]);
  const objects = await parsePack(demuxPack(await uploadPack(origin, req, doFetch)));
  const commit = objects.get(commitOid);
  if (commit?.type !== "commit") throw new Error(`birth-git: pack omitted commit ${commitOid}`);
  const treeLine = dec.decode(commit.payload).split("\n").find((l) => l.startsWith("tree "));
  const rootTree = treeLine ? objects.get(treeLine.slice(5)) : undefined;
  if (rootTree?.type !== "tree") throw new Error(`birth-git: pack omitted root tree of ${commitOid}`);
  const files: SourceFiles = {};
  const walk = (tree: Uint8Array, prefix: string) => {
    for (const entry of parseTree(tree)) {
      const path = prefix + entry.name;
      if (entry.mode === "160000") continue;
      if (entry.mode === "40000" || entry.mode === "040000") {
        const sub = objects.get(entry.oid);
        if (sub?.type !== "tree") throw new Error(`birth-git: pack omitted tree ${path}`);
        walk(sub.payload, `${path}/`);
      } else {
        const blob = objects.get(entry.oid);
        if (blob?.type !== "blob") throw new Error(`birth-git: pack omitted blob ${path}`);
        files[path] = fileValue(blob.payload);
      }
    }
  };
  walk(rootTree.payload, "");
  if (forImporter) {
    const excluded = Object.keys(files)
      .filter((p) => p.endsWith("/package.json") && isNonImportablePackage(files[p]))
      .map((p) => p.slice(0, -"package.json".length));
    if (excluded.length > 0) {
      for (const path of Object.keys(files)) {
        if (excluded.some((dir) => path.startsWith(dir) && path !== `${dir}package.json`))
          delete files[path];
      }
    }
  }
  return files;
}
