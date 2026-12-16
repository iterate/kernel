import { type InvokeHandle, print, type ItxExpression } from "iterate/expression";
import type { FileHandle, FileRecord, IterateContextApi } from "iterate/api";
import { LookupHandle, type ItxHostRoot, type LibraryItx } from "core-itx";
import { decodeBase64 } from "./bytes.ts";

type FilesItx = LibraryItx & Pick<IterateContextApi, "r2">;

export const libraryRoots = {
  files: {
    description:
      "mind files: `files.get(path).put({ contentType, data })`, `data` bytes (text: `new TextEncoder().encode(text)`) or a base64 string · `.bytes()` · `.url()` · `files.list(prefix)`",
    build: ({ itx }): IterateContextApi["files"] => ({
      get: (path) => fileHandle(withR2(itx), path),
      list: async (prefix = "") => {
        const records: FileRecord[] = [];
        for (let cursor: string | undefined; ; ) {
          const page = await withR2(itx).r2.list({
            prefix: fileKey(prefix),
            cursor,
            include: ["httpMetadata"],
          });
          for (const object of page.objects) records.push(fileRecord(object));
          if (!page.truncated) return records;
          cursor = page.cursor;
        }
      },
    }),
  },
} satisfies Record<string, ItxHostRoot>;

const fileKey = (path: string): string => path.replace(/^\/+/, "");

function fileBytes(data: Uint8Array | ArrayBuffer | string): {
  bytes: Uint8Array;
  contentType?: string;
} {
  if (typeof data !== "string")
    return { bytes: data instanceof Uint8Array ? data : new Uint8Array(data) };
  const dataUrl = /^data:([^;,]*)(?:;[^,]*)?,(.*)$/s.exec(data);
  const base64 = dataUrl ? dataUrl[2]! : data;
  const bytes = decodeBase64(base64.replace(/\s+/g, ""), () => {
    throw new Error(
      "files.get(path).put: a string `data` is base64 or a `data:` URL, and this one is neither; for text pass bytes: `data: new TextEncoder().encode(text)`",
    );
  });
  return { bytes, ...(dataUrl?.[1] && { contentType: dataUrl[1] }) };
}

const fileRecord = (object: {
  key: string;
  size: number;
  httpMetadata: { contentType?: string };
}): FileRecord => ({
  path: `/${object.key}`,
  contentType: object.httpMetadata.contentType || "application/octet-stream",
  size: object.size,
});

function fileHandle(itx: FilesItx, path: string): InvokeHandle & FileHandle {
  const key = fileKey(path);
  const verbs: FileHandle = {
    put: async (input) => {
      const { bytes, contentType } = fileBytes(input.data);
      return fileRecord(
        await itx.r2.put(key, bytes, {
          httpMetadata: {
            contentType: input.contentType || contentType || "application/octet-stream",
          },
        }),
      );
    },
    bytes: async () => {
      const object = await itx.r2.get(key);
      if (!object) throw new Error(`files: nothing at "/${key}"`);
      return object.data;
    },
    head: async () => {
      const object = await itx.r2.head(key);
      return object ? fileRecord(object) : null;
    },
    delete: () => itx.r2.delete(key),
    url: (input = {}) => itx.r2.presign({ key, ...input }),
  };
  return new LookupHandle(async (itxExpressionSteps) => {
    const [step, ...rest] = itxExpressionSteps;
    if (rest.length > 0 || !Array.isArray(step) || !(step[0] in verbs))
      throw new Error(
        `files.get(path): one of put({ contentType, data }) · bytes() · head() · delete() · url({ method?, expiresInSeconds? }), got ${print(itxExpressionSteps)}`,
      );
    const [verb, ...args] = step as [keyof FileHandle, ...unknown[]];
    return (verbs[verb] as (...verbArgs: unknown[]) => unknown)(...args);
  }) as InvokeHandle & FileHandle;
}

const withR2 = (itx: LibraryItx) => itx as FilesItx;
