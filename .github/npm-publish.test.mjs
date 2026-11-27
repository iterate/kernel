import assert from "node:assert/strict";
import { test } from "node:test";
import { differs, versionAt } from "./npm-publish.mjs";

test("a version names the dist-tag, the commit's date and the commit", () => {
  assert.equal(
    versionAt({
      version: "0.4.1",
      distTag: "main",
      committedAt: "2026-11-26T23:22:08+01:00",
      sha: "ca5d72a51c4447512af828687fc947a3ae0653f3",
    }),
    "0.4.1-main.20261126T222208Z-ca5d72a",
  );
});

const files = (manifest, more = {}) =>
  new Map(
    Object.entries({ "package.json": JSON.stringify(manifest), ...more }).map(([path, text]) => [
      path,
      Buffer.from(text),
    ]),
  );

test("the version, the commit, devDependencies and a dependency map's order are no difference", () => {
  assert.equal(
    differs(
      files(
        { name: "a", version: "1", gitHead: "x", dependencies: { b: "1", c: "2" } },
        { "index.js": "1" },
      ),
      files(
        {
          name: "a",
          version: "2",
          gitHead: "y",
          dependencies: { c: "2", b: "1" },
          devDependencies: {},
        },
        { "index.js": "1" },
      ),
    ),
    false,
  );
});

test("a changed file, a new file and a changed dependency are each a difference", () => {
  const base = files({ name: "a", dependencies: { b: "1" } }, { "index.js": "1" });
  assert.equal(
    differs(base, files({ name: "a", dependencies: { b: "1" } }, { "index.js": "2" })),
    true,
  );
  assert.equal(
    differs(
      base,
      files({ name: "a", dependencies: { b: "1" } }, { "index.js": "1", "more.js": "" }),
    ),
    true,
  );
  assert.equal(
    differs(base, files({ name: "a", dependencies: { b: "2" } }, { "index.js": "1" })),
    true,
  );
});
