import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { plainPageCss, plainPageCssHash, standalonePage } from "./standalone-page.ts";

test("plainPageCssHash matches SHA-256 of the inlined stylesheet", () => {
  const expected = `'sha256-${createHash("sha256").update(plainPageCss).digest("base64")}'`;
  expect(plainPageCssHash).toBe(expected);
  expect(plainPageCssHash).toBe("'sha256-eOpsA+PohMVZskqVroM9x40UXrfcbtKUoNY8w+xjSqg='");
  expect(standalonePage({ title: "T", head: "", body: "<p>ok</p>" })).toContain(
    `<style>${plainPageCss}</style>`,
  );
});
