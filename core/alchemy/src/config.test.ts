import * as v from "valibot";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkGadgetStorage, MindConfig, namesOf } from "./config.ts";

void test("MindConfig validates strict fields, mindId, hostname zones, owner emails, and state store", () => {
  assert.equal(v.safeParse(MindConfig, config()).success, true);
  assert.equal(v.safeParse(MindConfig, { ...config(), domain: "example.com" }).success, false);
  const { mindId: _, ...withoutMindId } = config();
  assert.equal(v.safeParse(MindConfig, withoutMindId).success, false);
  assert.equal(v.safeParse(MindConfig, { ...config(), mindId: "A".repeat(64) }).success, false);

  for (const ok of ["example.com", "iterate.example.com", "control.sub.example.net"])
    assert.equal(v.safeParse(MindConfig, { ...config(), controlPlaneHostname: ok }).success, true);
  for (const bad of ["a.b.example.com", "evil-example.com", "iterate.example.org"])
    assert.equal(v.safeParse(MindConfig, { ...config(), controlPlaneHostname: bad }).success, false);

  for (const email of ["ada@example.com", "ada@mail.sub.example.net"])
    assert.equal(v.safeParse(MindConfig, { ...config(), ownerEmails: [email] }).success, false);

  assert.equal(
    v.safeParse(MindConfig, {
      ...config(),
      alchemy: { stageName: "example-com", stateStoreName: "iterate-example-state" },
    }).success,
    false,
  );
  const names = namesOf(v.parse(MindConfig, config()));
  assert.equal(names.state, "iterate-example-com-state");
  for (const name of Object.values(names)) assert.match(name, /^iterate[-_]example[-_]com[-_]/);
});

void test("a forward address at a zone of the mind is refused to prevent mail loops", () => {
  for (const forwardTo of ["team@example.com", "team@mail.example.com", "team@SUB.example.net"])
    assert.equal(v.safeParse(MindConfig, { ...config(), mail: { forwardTo } }).success, false);
  assert.equal(
    v.safeParse(MindConfig, { ...config(), mail: { forwardTo: "team@notexample.com" } }).success,
    true,
  );
});

void test("owner email patterns refuse own zones and non-wildcard addresses", () => {
  assert.equal(
    v.safeParse(MindConfig, { ...config(), ownerEmailPatterns: ["*@company.example"] }).success,
    true,
  );
  for (const pattern of ["*@*", "ada@company.example", "*@example.com", "*@mail.sub.example.net"])
    assert.equal(v.safeParse(MindConfig, { ...config(), ownerEmailPatterns: [pattern] }).success, false);
});

function config() {
  return {
    mindId: "a".repeat(64),
    gadgetStorage: { mindId: "a".repeat(64), paths: [] },
    controlPlaneHostname: "iterate.example.com",
    ownerEmails: ["ada@example.org"],
    topology: "full-cloudflare",
    repos: [
      { path: "/repos/config", origin: "https://git.example.org/repos/config" },
      { path: "/repos/stdlib", origin: null },
    ],
    entry: { repo: "/repos/config", module: "worker.ts" },
    alchemy: { stageName: "example-com" },
    cloudflare: { accountId: "a".repeat(32), zones: ["example.com", "sub.example.net"] },
  };
}

void test("the mind's code is a module of one of the repos it is born with, each directly under /repos", () => {
  const parsed = (changed: object) => v.safeParse(MindConfig, { ...config(), ...changed });
  assert.equal(parsed({}).success, true);
  // an entry in a repo that the mind is not born with
  assert.deepEqual(
    parsed({ entry: { repo: "/repos/elsewhere", module: "worker.ts" } }).issues?.[0]?.path?.map(
      (part) => part.key,
    ),
    ["entry", "repo"],
  );
  // a repo deeper than one level cannot sit beside the others
  assert.equal(parsed({ repos: [{ path: "/repos/apps/dash", origin: null }] }).success, false);
  // an origin is a URL or null, never left out
  assert.equal(parsed({ repos: [{ path: "/repos/config" }] }).success, false);
  assert.equal(parsed({ repos: [] }).success, false);
  // what of the origin is cloned, when not its main: a branch as its ref, or a commit's whole id
  const at = (ref: string) =>
    parsed({ repos: [{ path: "/repos/config", origin: "https://git.example.org/repos/c", ref }] }).success;
  assert.equal(at("refs/heads/ada/try-it"), true);
  assert.equal(at("aaaaabbbbbccccc111112222233333aaaaabbbbb"), true);
  assert.equal(at("next"), false);
  assert.equal(at("aaaaabbbbbcc"), false);
});

void test("hosted gadget storage requires an exact inventory for this mind", () => {
  const { gadgetStorage, ...base } = config();
  assert.equal(v.safeParse(MindConfig, base).success, false);
  assert.equal(v.safeParse(MindConfig, { ...base, topology: "external-mind-connects-into-cloudflare-boundary" }).success, true);
  const valid = (paths: string[], mindId = gadgetStorage.mindId) =>
    v.safeParse(MindConfig, { ...base, gadgetStorage: { mindId, paths } }).success;
  assert.equal(valid(["/devices", "/devices/a/child"]), true);
  assert.equal(valid([], "b".repeat(64)), false);
  assert.equal(valid(["/devices/a", "/devices/a"]), false);
  for (const bad of ["/devices-old", "/devices/", "/devices//a", "/devices/../a", "/devices/.", "/gadgets/live/a", "/devices/x\0y"])
    assert.equal(valid([bad]), false);
});

void test("both Worker plans retain the first inventory, including interrupted upgrades", () => {
  for (const [worker, key] of [["Mind", "ITERATE"], ["Boundary", "DEPLOY_CONFIG"]]) {
    const mindId = "a".repeat(64);
    const env = (paths?: string[], id = mindId) => ({
      [key]: JSON.stringify({ mindId: id, gadgetStorage: paths && { mindId: id, paths } }),
    });
    const pins = ["/devices/board", "/devices/board/sensors"];
    checkGadgetStorage(worker, undefined, env([]));
    checkGadgetStorage(worker, env(), env(pins));
    checkGadgetStorage(worker, env(pins), env(pins));
    assert.throws(() => checkGadgetStorage(worker, env(), env(pins, "b".repeat(64))), /mind ID/);
    for (const changed of [undefined, [], pins.slice(0, 1), [...pins, "/devices/extra"]])
      assert.throws(() => checkGadgetStorage(worker, env(pins), env(changed)), /pinned/);
    assert.throws(() => checkGadgetStorage(worker, env([]), env(pins)), /pinned/);
    assert.throws(() => checkGadgetStorage(worker, env(pins), {}), /verify/);
  }
});
