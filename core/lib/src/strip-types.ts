// strip-types.ts — THE ONE TYPE STRIPPER: the kernel's tree loader strips a `.ts` file of a mind's
// repo with it (core/lib/src/publication-check/module-resolution.ts), and a loaded Worker imports it
// to serve TypeScript as the loader would run it (`import { stripTypes } from "iterate/strip-types"`).
//
// Sucrase (410 KB) is imported at the first ask, not with the module: an isolate that strips
// nothing never evaluates it.

type Transform = (typeof import("sucrase"))["transform"];
let transform: Transform | undefined;

/** The stripper, once sucrase is loaded: it throws what sucrase throws for code that does not
 *  parse as TypeScript. `filePath` names the file in that error. */
export async function typeStripper(): Promise<(code: string, filePath?: string) => string> {
  const loaded = (transform ??= (await import("sucrase")).transform);
  return (code, filePath) =>
    loaded(code, {
      transforms: ["typescript"],
      disableESTransforms: true,
      ...(filePath !== undefined && { filePath }),
    }).code;
}

/** `code` with its types taken out, and nothing else changed: no JSX, no module or syntax
 *  transform. */
export async function stripTypes(code: string, filePath?: string): Promise<string> {
  return (await typeStripper())(code, filePath);
}
