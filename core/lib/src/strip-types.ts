/// <reference path="./sucrase-internals.d.ts" />
// strip-types.ts — THE ONE TYPE STRIPPER: the kernel's tree loader strips a `.ts` file of a mind's
// repo with it (core/lib/src/publication-check/module-resolution.ts), and a loaded Worker imports it
// to serve TypeScript as the loader would run it (`import { stripTypes } from "iterate/strip-types"`).
//
// Sucrase (410 KB) is imported at the first ask, not with the module: an isolate that strips
// nothing never evaluates it.
//
// ONLY ERASABLE TYPESCRIPT IS STRIPPED. Sucrase compiles an enum and a parameter property to
// runtime code and drops a namespace or an ambient body with all the code in it, so a file with
// one of those is refused with each construct and its line, before anything is stripped.

type Sucrase = {
  transform: (typeof import("sucrase/dist/index.js"))["transform"];
  parse: (typeof import("sucrase/dist/parser/index.js"))["parse"];
  TokenType: typeof import("sucrase/dist/parser/tokenizer/types.js").TokenType;
  ContextualKeyword: typeof import("sucrase/dist/parser/tokenizer/keywords.js").ContextualKeyword;
};
type Token = ReturnType<Sucrase["parse"]>["tokens"][number];
let sucrase: Sucrase | undefined;

async function loadSucrase(): Promise<Sucrase> {
  const [{ transform }, { parse }, { TokenType }, { ContextualKeyword }] = await Promise.all([
    import("sucrase/dist/index.js").then(commonJs),
    import("sucrase/dist/parser/index.js").then(commonJs),
    import("sucrase/dist/parser/tokenizer/types.js").then(commonJs),
    import("sucrase/dist/parser/tokenizer/keywords.js").then(commonJs),
  ]);
  return { transform, parse, TokenType, ContextualKeyword };
}

// Node names a CommonJS module's exports on its namespace; the platform's esbuild bundle has
// them on `default` alone.
const commonJs = <T>(namespace: T): T => (namespace as { default?: T }).default ?? namespace;

/** The stripper, once sucrase is loaded. It throws what sucrase throws for code that does not
 *  parse as TypeScript, and a `NotErasableTypeScript` error for TypeScript whose types cannot just
 *  be taken out. `filePath` names the file in either error. */
export async function typeStripper(): Promise<(code: string, filePath?: string) => string> {
  const loaded = (sucrase ??= await loadSucrase());
  return (code, filePath) => {
    const found = notErasable(loaded, code, filePath);
    if (found.length > 0) throw new NotErasableTypeScript(code, filePath, found);
    return loaded.transform(code, {
      transforms: ["typescript"],
      disableESTransforms: true,
      ...(filePath !== undefined && { filePath }),
    }).code;
  };
}

/** `code` with its types taken out, and nothing else changed: no JSX, no module or syntax
 *  transform. */
export async function stripTypes(code: string, filePath?: string): Promise<string> {
  return (await typeStripper())(code, filePath);
}

export type NotErasableConstruct = {
  construct: string;
  why: string;
  line: number;
  column: number;
};

export class NotErasableTypeScript extends Error {
  override name = "NotErasableTypeScript";
  readonly constructs: NotErasableConstruct[];
  constructor(code: string, filePath: string | undefined, found: Found[]) {
    const constructs = found
      .sort((a, b) => a.at - b.at)
      .map(({ at, construct, why }) => ({
        construct,
        why,
        ...lineAndColumn(code, at),
      }));
    super(
      `${filePath ?? "the code"} is TypeScript that is not erasable: only types may be taken out of ` +
        `a file that the kernel loads, and these constructs are code:\n` +
        constructs
          .map((c) => {
            const where =
              filePath === undefined
                ? `line ${c.line}, column ${c.column}`
                : `${filePath}:${c.line}:${c.column}`;
            return `  ${where} ${c.construct}: ${c.why}`;
          })
          .join("\n"),
    );
    this.constructs = constructs;
  }
}

type Found = { at: number; construct: string; why: string };

function lineAndColumn(code: string, at: number): { line: number; column: number } {
  const before = code.slice(0, at);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { line: before.split("\n").length, column: at - lineStart + 1 };
}

function notErasable(s: Sucrase, code: string, filePath: string | undefined): Found[] {
  if (filePath !== undefined && /\.d\.[mc]?ts$/.test(filePath)) return [];
  const { TokenType: tt, ContextualKeyword: kw } = s;
  let parsed: ReturnType<Sucrase["parse"]>;
  try {
    parsed = s.parse(code, false, true, false);
  } catch (error) {
    let withJsx: ReturnType<Sucrase["parse"]>;
    try {
      withJsx = s.parse(code, true, true, false);
    } catch {
      return []; // not TypeScript at all: the transform throws sucrase's own error
    }
    const tag = withJsx.tokens.find((t) => t.type === tt.jsxTagStart);
    return [
      {
        at: tag?.start ?? 0,
        construct: "JSX",
        why: `a .ts file holds no JSX (${error instanceof Error ? error.message : String(error)})`,
      },
    ];
  }
  const { tokens, scopes } = parsed;
  const text = (t: Token | undefined) => (t ? code.slice(t.start, t.end) : "");

  const opens = new Set([tt.parenL, tt.bracketL, tt.braceL, tt.braceBarL, tt.dollarBraceL]);
  const closes = new Set([tt.parenR, tt.bracketR, tt.braceR, tt.braceBarR]);
  const closer = new Array<number>(tokens.length).fill(tokens.length);
  const open: number[] = [];
  tokens.forEach((t, i) => {
    if (opens.has(t.type)) open.push(i);
    else if (closes.has(t.type)) closer[open.pop() ?? i] = i;
  });
  const bodyEnd = (from: number): number => {
    for (let j = from; j < tokens.length; j++) if (tokens[j]!.type === tt.braceL) return closer[j]!;
    return tokens.length;
  };
  const inParameterList = (i: number): boolean => {
    for (let j = i - 1; j >= 0; j--) {
      if (opens.has(tokens[j]!.type) && closer[j]! > i) return tokens[j]!.type === tt.parenL;
    }
    return false;
  };
  const modifiers = new Set([tt._public, tt._private, tt._protected, tt._readonly, tt._override]);

  const found: Found[] = [];
  let ambientEnd = -1;
  const refused: Array<[number, number]> = [];
  tokens.forEach((t, i) => {
    if (i <= (refused.at(-1)?.[1] ?? -1)) return;
    const next = tokens[i + 1];
    const ambient = i <= ambientEnd;
    if (t.type === tt._declare && next?.type === tt.name) {
      const declared = next.contextualKeyword;
      if (declared === kw._namespace || declared === kw._module || declared === kw._global) {
        ambientEnd = Math.max(ambientEnd, bodyEnd(i));
      }
    } else if (
      !ambient &&
      t.isType &&
      t.type === tt.name &&
      (t.contextualKeyword === kw._namespace || t.contextualKeyword === kw._module) &&
      next?.type === tt.name
    ) {
      found.push({
        at: t.start,
        construct: `${text(t)} ${text(next)}`,
        why:
          "a namespace that is not declared is dropped with all the code in it; " +
          "export its members from the module, or write `declare namespace` for types alone",
      });
      refused.push([i, bodyEnd(i)]);
    } else if (t.type === tt._enum && !t.isType) {
      found.push({
        at: tokens[i - 1]?.type === tt._const ? tokens[i - 1]!.start : t.start,
        construct: `enum ${text(next)}`,
        why: "an enum compiles to an object; use a union of literal types, or an object `as const`",
      });
    } else if (
      modifiers.has(t.type) &&
      !t.isType &&
      !modifiers.has(tokens[i - 1]?.type ?? tt.eof) &&
      inParameterList(i)
    ) {
      let name = i + 1;
      while (modifiers.has(tokens[name]?.type ?? tt.eof)) name++;
      found.push({
        at: t.start,
        construct: `parameter property \`${code.slice(t.start, tokens[name]?.end ?? t.end)}\``,
        why: "a parameter property compiles to an assignment; declare the field and assign it in the constructor",
      });
    } else if (
      !ambient &&
      t.type === tt._import &&
      next?.type === tt.name &&
      tokens[i + 2]?.type === tt.eq
    ) {
      found.push({
        at: t.start,
        construct: `import ${text(next)} =`,
        why: "an import alias is compiled or dropped; use `import` or a `const`",
      });
    } else if (!ambient && t.type === tt._export && next?.type === tt.eq) {
      found.push({
        at: t.start,
        construct: "export =",
        why: "use `export default`",
      });
    }
  });

  let bodiesEnd = -1;
  for (const scope of [...scopes].sort((a, b) => a.startTokenIndex - b.startTokenIndex)) {
    const start = tokens[scope.startTokenIndex];
    if (scope.startTokenIndex <= bodiesEnd || start?.type !== tt.braceL || !start.isType) continue;
    if (refused.some(([from, to]) => from < scope.startTokenIndex && scope.startTokenIndex < to))
      continue;
    found.push({
      at: start.start,
      construct: "a body in a `declare`",
      why: "a declaration is erased with its body, so this code would never run",
    });
    bodiesEnd = scope.endTokenIndex;
  }
  return found;
}
