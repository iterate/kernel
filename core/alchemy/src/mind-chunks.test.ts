import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { PLATFORM_MODULES_CHUNK } from "./mind-chunks.ts";

test("the platform modules' chunk takes the generated file alone", () => {
  const file = resolve(import.meta.dirname, "../../mind-worker/src/generated/platform-modules.js");
  assert.ok(PLATFORM_MODULES_CHUNK.test(file));
  assert.ok(PLATFORM_MODULES_CHUNK.test(file.replaceAll("/", "\\")));
  for (const other of ["client-module.js", "sandbox-files-tool.js", "platform-modules.d.ts"]) {
    assert.ok(!PLATFORM_MODULES_CHUNK.test(file.replace("platform-modules.js", other)), other);
  }
});
