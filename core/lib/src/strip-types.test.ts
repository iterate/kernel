import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { NotErasableTypeScript, stripTypes } from "./strip-types.ts";

async function refusal(code: string, filePath?: string): Promise<NotErasableTypeScript> {
  const error = await stripTypes(code, filePath).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(NotErasableTypeScript);
  return error as NotErasableTypeScript;
}

const constructs = async (code: string) =>
  (await refusal(code, "src/a.ts")).constructs.map(({ construct, line }) => [line, construct]);

test("erasable TypeScript is stripped as before: types out, the rest untouched", async () => {
  const code = [
    'import type { A } from "./a.ts";',
    'import { b, type C } from "./b.ts";',
    "export interface I { x: number }",
    "export type T = A | C;",
    "declare const g: number;",
    "declare namespace Ambient { const x: number; function f(): void; namespace Inner { type U = 1 } }",
    'declare module "m" { export = Q; }',
    "declare global { interface Window { y: string } }",
    "declare enum Gone { A }",
    "declare function overloaded(): void;",
    "function f(x: number): void;",
    "function f(x: unknown) { return x as number satisfies number; }",
    "abstract class K<T> { private a = 1; protected readonly b: T | undefined; declare c: string; abstract m(): void; constructor(d: number) { this.b = undefined; } }",
    "const namespace = 1, module = { exports: 2 }, readonly = 3;",
    "const o = new (class extends K<number> { m() { return `${o}`; } override async n() {} })(1);",
    'import type R = require("r");',
    "export const v = b<string>(namespace + readonly + module.exports);",
  ].join("\n");
  const out = await stripTypes(code, "src/ok.ts");
  expect(out).toContain('import { b, } from "./b.ts";');
  expect(out).toContain("function f(x) { return x ; }");
  expect(out).toContain("constructor(d) { this.b = undefined; }");
  expect(out).toContain("const namespace = 1, module = { exports: 2 }, readonly = 3;");
  expect(out).toContain("export const v = b(namespace + readonly + module.exports);");
  expect(out).not.toMatch(/interface|declare|Ambient|Gone|abstract|satisfies|require/);
});

test("a namespace beside valid code is refused, not dropped to a blank", async () => {
  const code =
    "export const a = 1;\n\nexport namespace N {\n  export const b = 2;\n}\nexport const c = 3;\n";
  const error = await refusal(code, "src/n.ts");
  expect(error.message).toContain("src/n.ts is TypeScript that is not erasable");
  expect(error.message).toContain(
    "src/n.ts:3:8 namespace N: a namespace that is not declared is dropped",
  );
  expect(error.constructs).toEqual([
    expect.objectContaining({ construct: "namespace N", line: 3, column: 8 }),
  ]);
  expect(await constructs("module Legacy { const x = 1 }")).toEqual([[1, "module Legacy"]]);
  expect(await constructs("namespace A.B { export type T = 1 }")).toEqual([[1, "namespace A"]]);
  expect(await constructs("namespace Fns { function f() { return 1 } }")).toEqual([
    [1, "namespace Fns"],
  ]);
});

test("a `/*` inside a string starts no comment, so a namespace after it is still refused", async () => {
  const code =
    'const p = "/agents/*";\nnamespace N { export const x = 1 }\n/** doc */\nexport const q = p;';
  expect(await constructs(code)).toEqual([[2, "namespace N"]]);
});

test("an enum is refused, a const enum too", async () => {
  expect(await constructs("const x = 1;\nenum E { A, B }\nexport const enum F { C }")).toEqual([
    [2, "enum E"],
    [3, "enum F"],
  ]);
});

test("a constructor parameter property is refused, once for each parameter", async () => {
  const code = [
    "class C {",
    "  private field = 1;",
    "  constructor(",
    "    public a: number,",
    "    protected override readonly b = 2,",
    "    plain: string,",
    "    private { c }: { c: number },",
    "  ) {}",
    "}",
  ].join("\n");
  expect(await constructs(code)).toEqual([
    [4, "parameter property `public a`"],
    [5, "parameter property `protected override readonly b`"],
    [7, "parameter property `private {`"],
  ]);
});

test("a body in a `declare` is refused: it would be erased with the declaration", async () => {
  expect(
    await constructs(
      [
        "declare function f(): { a: number } { return { a: 1 }; }",
        "declare class K { m(): void { run(); } n(): void; }",
        "declare namespace D { function g() { return 1 } }",
        "declare function ok(): { a: number };",
      ].join("\n"),
    ),
  ).toEqual([
    [1, "a body in a `declare`"],
    [2, "a body in a `declare`"],
    [3, "a body in a `declare`"],
  ]);
});

test("JSX in a .ts file is refused by name, where it starts", async () => {
  const error = await refusal(
    'const x = 1;\nconst el = <div className="a">hi</div>;\n',
    "src/j.ts",
  );
  expect(error.constructs).toEqual([
    expect.objectContaining({ construct: "JSX", line: 2, column: 12 }),
  ]);
  expect(error.message).toContain("src/j.ts:2:12 JSX: a .ts file holds no JSX");
});

test("an import alias and `export =` are refused", async () => {
  expect(await constructs('import x = require("y");\nimport A = N.B;\nexport = x;')).toEqual([
    [1, "import x ="],
    [2, "import A ="],
    [3, "export ="],
  ]);
});

test("every construct of a file is named, in order, and code that is not TypeScript still throws sucrase's error", async () => {
  const error = await refusal(
    "enum E { A }\nnamespace N {}\nclass C { constructor(private x) {} }",
  );
  expect(error.message).toMatch(
    /line 1, column 1 enum E[^]*line 2, column 1 namespace N[^]*line 3, column 23 parameter property `private x`/,
  );
  await expect(stripTypes("const = ;", "src/bad.ts")).rejects.toThrow(/src\/bad\.ts/);
  await expect(stripTypes("const = ;", "src/bad.ts")).rejects.not.toBeInstanceOf(
    NotErasableTypeScript,
  );
});

test("a declaration file is ambient, so its namespace is types alone", async () => {
  const code = "export namespace N { const a: number }\n";
  expect((await stripTypes(code, "types/a.d.ts")).trim()).toBe("");
  await refusal(code, "types/a.ts");
});

test("strip-types.ts typechecks under nodenext, as a repo that links iterate compiles it", () => {
  const dir = mkdtempSync(join(tmpdir(), "strip-types-nodenext-"));
  const compilerOptions = {
    module: "nodenext",
    moduleResolution: "nodenext",
    target: "es2022",
    lib: ["es2024"],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const files = [fileURLToPath(new URL("./strip-types.ts", import.meta.url))];
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, files }));
  const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));
  try {
    expect(() =>
      execFileSync(tsc, ["-p", join(dir, "tsconfig.json")], { encoding: "utf8" }),
    ).not.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
