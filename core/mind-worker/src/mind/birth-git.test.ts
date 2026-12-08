import { expect, test } from "vitest";
import { fetchGitTip } from "./birth-git.ts";

const RELEASE = "1".repeat(40);
const MAIN = "2".repeat(40);
const pkt = (line: string) => `${(line.length + 5).toString(16).padStart(4, "0")}${line}\n`;

/** An origin that answers ls-refs with these refs, and records the prefixes that it was asked. */
function originWith(refs: Record<string, string>) {
  const asked: string[] = [];
  const doFetch = async (request: Request) => {
    const body = await request.text();
    asked.push(...[...body.matchAll(/ref-prefix (\S+)/g)].map((match) => match[1]!));
    return new Response(`${Object.entries(refs).map(([name, oid]) => pkt(`${oid} ${name}`)).join("")}0000`);
  };
  return { asked, doFetch };
}

test("a repo named with no ref is born from its origin's release, and from main while there is none", async () => {
  const both = originWith({ "refs/heads/main": MAIN, "refs/heads/release": RELEASE, "refs/heads/release-line": "3".repeat(40) });
  expect(await fetchGitTip("https://git.example.com/repos/stdlib", undefined, both.doFetch)).toBe(RELEASE);
  expect(both.asked).toEqual(["refs/heads/release", "refs/heads/main"]);

  const mainOnly = originWith({ "refs/heads/main": MAIN });
  expect(await fetchGitTip("https://git.example.com/repos/stdlib", undefined, mainOnly.doFetch)).toBe(MAIN);
  expect(await fetchGitTip("https://git.example.com/repos/stdlib", undefined, originWith({}).doFetch)).toBe(null);
});

test("a ref that the birth names is the one taken", async () => {
  const origin = originWith({ "refs/heads/main": MAIN, "refs/heads/release": RELEASE });
  expect(await fetchGitTip("https://git.example.com/repos/stdlib", "refs/heads/main", origin.doFetch)).toBe(MAIN);
  expect(origin.asked).toEqual(["refs/heads/main"]);
  expect(await fetchGitTip("https://git.example.com/repos/stdlib", RELEASE, origin.doFetch)).toBe(RELEASE);
});
