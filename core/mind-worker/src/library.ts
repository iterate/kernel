import { z } from "zod";
import { InvokeHandle, print, type ItxExpression } from "iterate/expression";
import { codedError, resolveContextPath } from "iterate/lib";
import type { EventInput, StreamEvent } from "iterate/stream/processor";
import type {
  EntityCollectionApi,
  FileHandle,
  FileRecord,
  IterateContextApi,
} from "iterate/api";
import type { Caller, ItxHostRoot, LibraryItx } from "core-itx";
import { decodeBase64 } from "./bytes.ts";
import { RepoContract } from "./repo/contract.ts";
import type { RepoFacet, repoVerbs } from "./repo/durable-object.ts";

type FilesItx = LibraryItx & Pick<IterateContextApi, "r2">;
type RepoRoot = EntityCollectionApi<
  InvokeHandle &
    Pick<RepoFacet, (typeof repoVerbs)[number]> & {
      append(...events: EventInput<typeof RepoContract>[]): Promise<StreamEvent[]>;
    }
>;

export const libraryRoots = {
  repos: {
    description:
      "git on Artifacts; `/repos/config` is the mind's code: `repos.get(path).readFile(f)` · `commitFiles({ message, changes, parent? })` with whole files (edit the text in your script: `replace`, a regex) · `repos.list()` · `repos.delete(path)` ARCHIVES the repo and deletes nothing: it leaves the list, is still read and takes no write, and `repos.create(path)` restores it",
    build: (scope): RepoRoot => reposRoot(scope.itx, scope),
  },
  files: {
    description:
      "mind files: `files.get(path).put({ contentType, data })`, `data` bytes (text: `new TextEncoder().encode(text)`) or a base64 string · `.bytes()` · `.url()` · `files.list(prefix)`",
    build: ({ itx }): IterateContextApi["files"] => ({
      get: (path) => fileHandle(withR2(itx), path),
      list: async (prefix = "") => {
        const records: FileRecord[] = [];
        for (let cursor: string | undefined; ;) {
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

const originOf = (caller: Caller, ownPath: string): string => caller.path || ownPath;

const isStrictlyBeneath = (origin: string, absolute: string): boolean =>
  absolute !== origin && absolute.startsWith(origin === "/" ? "/" : `${origin}/`);

function reposRoot(
  itx: LibraryItx,
  deps: { caller: () => Caller; path: string },
): RepoRoot {
  const absoluteOf = (path: string) => {
    const origin = originOf(deps.caller(), deps.path);
    return { origin, absolute: resolveContextPath(origin, path) };
  };
  return {
    get: (path) => repoHandle(itx, path, deps.caller(), deps.path) as ReturnType<RepoRoot["get"]>,
    list: () =>
      mindFacet(itx, [["repos"], ["list"]]) as Promise<{ path: string; createdAt: string }[]>,
    create: async (path) => {
      const { origin, absolute } = absoluteOf(path);
      if (absolute === origin || isStrictlyBeneath(absolute, origin))
        throw codedError(
          "FORBIDDEN",
          `repos.create(${JSON.stringify(path)}) from ${JSON.stringify(origin)}: a context creates neither itself nor its own ancestor`,
        );
      return mindFacet(itx, [["repos"], ["create", absolute, { creator: origin }]]) as Promise<{
        path: string;
      }>;
    },
    delete: async (path) =>
      mindFacet(itx, [["repos"], ["delete", absoluteOf(path).absolute]]) as Promise<{
        path: string;
      }>,
  };
}

// Spelled at the fixed point (`itx.builtins.cd`) so a jailed context still reaches the repo and `/`.
async function mindFacet(itx: LibraryItx, steps: ItxExpression): Promise<unknown> {
  const context = await itx.builtins.cd("/");
  return context.invoke(["facets", ["get", "mind"], ...steps]);
}

function repoHandle(
  itx: LibraryItx,
  path: string,
  caller: Caller,
  ownPath: string,
): InvokeHandle {
  const dispatch = async (itxExpressionSteps: ItxExpression) => {
    const entityPath = resolveContextPath(originOf(caller, ownPath), path);
    const [first, ...rest] = itxExpressionSteps;
    if (Array.isArray(first) && first[0] === "append" && rest.length === 0) {
      const [, ...events] = first;
      const parsed = events.map((event) => {
        const input = z
          .object({
            type: z.string(),
            payload: z.unknown(),
            idempotencyKey: z.string().optional(),
            metadata: z.record(z.string(), z.unknown()).optional(),
            ephemeral: z.literal(true).optional(),
          })
          .parse(event);
        const schema = RepoContract.payloadSchemaFor(input.type);
        if (!schema)
          throw new Error(
            `repo.append: ${JSON.stringify(input.type)} is not an event the repo contract owns`,
          );
        return { ...input, payload: schema.parse(input.payload ?? {}) };
      });
      if (caller.app)
        for (const { idempotencyKey } of parsed)
          if (
            idempotencyKey &&
            /^(?:itx|mind|repo|workspace|sandbox|secret)[/@]/.test(idempotencyKey)
          )
            throw codedError(
              "FORBIDDEN",
              `idempotency key ${JSON.stringify(idempotencyKey)} is the platform's`,
            );
      return (await itx.cd(entityPath)).invoke([["append", ...parsed]]);
    }
    const context = await itx.builtins.cd(entityPath);
    if (Array.isArray(first) && (first[0] === "pull" || first[0] === "push")) {
      const callerContext = await itx.builtins.cd(originOf(caller, ownPath));
      return context.invoke([
        "facets",
        ["get", "repo"],
        [first[0], first[1], (request: Request) => callerContext.invoke([["fetch", request]])],
        ...rest,
      ]);
    }
    return context.invoke(["facets", ["get", "repo"], ...itxExpressionSteps]);
  };
  return new InvokeHandle(dispatch);
}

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
  return new InvokeHandle(async (itxExpressionSteps) => {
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
