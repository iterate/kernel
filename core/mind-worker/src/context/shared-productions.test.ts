import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CODE_PRODUCTIONS, SharedProductions } from "./shared-productions.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const shared = () => new SharedProductions<string>({ waitMs: 1_000, keepMs: 5_000, keepSize: 10 });
const sized = (value: string) => ({ value, size: async () => value.length });

test("callers that ask while a production is under way get that one, and callers after it get what is kept, until it is kept no longer", async () => {
  const productions = shared();
  let runs = 0;
  let finish = (_value: string) => {};
  const produce = () => {
    runs++;
    return new Promise<ReturnType<typeof sized>>((resolve) => {
      finish = (value) => resolve(sized(value));
    });
  };
  const asked = Array.from({ length: 50 }, () => productions.get("a", produce));
  await vi.advanceTimersByTimeAsync(10);
  finish("code");
  const answers = await Promise.all(asked);
  expect(runs).toBe(1);
  expect(answers.map(({ value }) => value)).toEqual(Array(50).fill("code"));
  expect(answers.filter((answer) => !answer.shared)).toHaveLength(1);
  // kept: KV may not answer the callers of the next minute
  expect(await productions.get("a", produce)).toEqual({ value: "code", shared: true });
  // another key is another production
  const other = productions.get("b", produce);
  await vi.advanceTimersByTimeAsync(0);
  finish("other");
  expect(await other).toEqual({ value: "other", shared: false });
  expect(runs).toBe(2);
  await vi.advanceTimersByTimeAsync(5_000);
  const again = productions.get("a", produce);
  await vi.advanceTimersByTimeAsync(0);
  finish("code 2");
  expect(await again).toEqual({ value: "code 2", shared: false });
});

test("a caller that another's production failed produces in its place, once: its request may have ended, and a producer that fails for all runs twice, not once for each", async () => {
  const productions = shared();
  let runs = 0;
  const failing = async () => {
    runs++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new Error(`the producer failed ${runs}`);
  };
  const asked = Array.from({ length: 30 }, () =>
    productions.get("a", failing).catch((error: Error) => error.message),
  );
  await vi.advanceTimersByTimeAsync(20);
  const answers = await Promise.all(asked);
  expect(runs).toBe(2);
  expect(answers).toEqual(["the producer failed 1", ...Array(29).fill("the producer failed 2")]);

  // the first one's request ended: those that waited on it get the code all the same
  runs = 0;
  const ended = productions
    .get("b", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error("This promise was created by a request that has since ended");
    })
    .catch(() => "ended");
  const waiting = Array.from({ length: 30 }, () =>
    productions.get("b", async () => {
      runs++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return sized("code");
    }),
  );
  await vi.advanceTimersByTimeAsync(20);
  expect(await ended).toBe("ended");
  const got = await Promise.all(waiting);
  expect(got.map(({ value }) => value)).toEqual(Array(30).fill("code"));
  expect(runs).toBe(1);
  // the one that produced in its place is told why, with the first failure's message whole
  expect(got.filter(({ tookOver }) => tookOver).map(({ tookOver }) => tookOver)).toEqual([
    {
      why: "failed",
      waitedMs: 20,
      error: "This promise was created by a request that has since ended",
    },
  ]);
});

test("a caller waits no longer than the wait on a production whose request ended: the first that stops waiting produces, and the rest share that", async () => {
  const productions = shared();
  const runs: string[] = [];
  // its request ended: the promise never settles
  void productions.get("a", () => {
    runs.push("ended");
    return new Promise(() => {});
  });
  await vi.advanceTimersByTimeAsync(400);
  const waiting = Array.from({ length: 3 }, () =>
    productions.get("a", async () => {
      runs.push("in its place");
      return sized("code");
    }),
  );
  await vi.advanceTimersByTimeAsync(599);
  expect(runs).toEqual(["ended"]);
  await vi.advanceTimersByTimeAsync(1);
  const answers = await Promise.all(waiting);
  expect(runs).toEqual(["ended", "in its place"]);
  expect(
    answers
      .map(({ value, shared, tookOver }) => `${value} ${shared} ${JSON.stringify(tookOver)}`)
      .sort(),
  ).toEqual([
    'code false {"why":"late","waitedMs":600}',
    "code true undefined",
    "code true undefined",
  ]);
});

test("what is kept is bounded by its size: the oldest goes first, a value over the bound or with no size is not kept", async () => {
  const productions = shared();
  const once = (value: string) => productions.get(value[0]!, async () => sized(value));
  const isKept = async (key: string) =>
    (await productions.get(key, async () => ({ value: "", size: async () => undefined }))).shared;
  await once("aaaa");
  await once("bbbb");
  await once("cccc"); // 12 over 10: "a" goes
  expect([await isKept("a"), await isKept("b"), await isKept("c")]).toEqual([false, true, true]);
  await once("ddddddddddd"); // 11: over the bound alone, and nothing goes for it
  expect([await isKept("d"), await isKept("b"), await isKept("c")]).toEqual([false, true, true]);
});

test("a facet's code made at one wake is shared with a wake ten minutes later, and made again after fifteen", async () => {
  const productions = new SharedProductions<string>(CODE_PRODUCTIONS);
  let runs = 0;
  const produce = async () => sized(`code ${++runs}`);
  expect(await productions.get("config", produce)).toEqual({ value: "code 1", shared: false });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(await productions.get("config", produce)).toEqual({ value: "code 1", shared: true });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(await productions.get("config", produce)).toEqual({ value: "code 2", shared: false });
});
