// A session whose page gave its line up as dead ends its lends as drops (each pager closes with a
// drop's code, so the context keeps the key's rows for a dropped pager's grace), and the rest as ever.
import { expect, test } from "vitest";
import { SessionTeardown } from "./session.ts";

const ledger = () => {
  const done: string[] = [];
  const teardown = new SessionTeardown();
  teardown.add("lend", { dispose: () => void done.push("lend disposed"), drop: () => void done.push("lend dropped") });
  teardown.add("socket", { dispose: () => void done.push("socket disposed") });
  return { done, teardown };
};

test("a dropped session drops what can be dropped and disposes the rest", () => {
  const { done, teardown } = ledger();
  teardown.disposeAll(true);
  expect(done).toEqual(["lend dropped", "socket disposed"]);
});

test("a session that ends cleanly disposes everything", () => {
  const { done, teardown } = ledger();
  teardown.disposeAll();
  expect(done).toEqual(["lend disposed", "socket disposed"]);
});

test("removing a registered rule before the pager close arrives still reports revocation", () => {
  const teardown = new SessionTeardown();
  const ends: (string | undefined)[] = [];
  const handle = teardown.add("lend", {
    registration: "receipt",
    dispose: reason => ends.push(reason),
  });
  teardown.dispose("lend");
  handle.dispose();
  expect(ends).toEqual(["revoked"]);
});
