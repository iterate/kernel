import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { plainPageCss, plainPageCssHash, standalonePage } from "./standalone-page.ts";

test("plainPageCssHash matches SHA-256 of the inlined stylesheet", () => {
  const expected = `'sha256-${createHash("sha256").update(plainPageCss).digest("base64")}'`;
  expect(plainPageCssHash).toBe(expected);
  expect(plainPageCssHash).toBe("'sha256-ZVIH7djy5NEFDVgZ4+JgzVr7RV5TLtUj2Uw9Hg9ODK0='");
  expect(standalonePage({ title: "T", head: "", body: "<p>ok</p>" })).toContain(
    `<style>${plainPageCss}</style>`,
  );
});
