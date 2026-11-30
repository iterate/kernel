import { ActRule } from "iterate/acts";
import { expect, test, vi } from "vitest";
import { gateOf, heldVerbRules } from "./held-verb-rules.ts";

test("the verb rules are read once for a few seconds, and a mail's rule is not among them", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => ({ rules: [verb, mail] }));
  const rules = heldVerbRules(read, 5_000);
  expect([await rules(), await rules()]).toEqual([[verb], [verb]]);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await rules();
  expect(read).toHaveBeenCalledTimes(2);
});

// held-verb-rules.ts says why a call never waits on another call's read.
test("before the first read, a call while another call's read is in flight makes its own read, and never waits on that one", async () => {
  const answers: ((answer: { rules: ActRule[] }) => void)[] = [];
  const rules = heldVerbRules(() => new Promise((answer) => answers.push(answer)));
  // the first request's read never answers here, as when its request has ended
  void rules();
  const second = rules();
  expect(answers).toHaveLength(2);
  answers[1]({ rules: [verb] });
  expect(await second).toEqual([verb]);
});

test("one call reads rules that are too old: the calls beside it take the last rules and wait for nothing", async () => {
  vi.useFakeTimers();
  const answers: ((answer: { rules: ActRule[] }) => void)[] = [];
  const read = vi.fn(() => new Promise<{ rules: ActRule[] }>((answer) => answers.push(answer)));
  const rules = heldVerbRules(read, 5_000);
  const first = rules();
  answers[0]({ rules: [verb] });
  await first;
  await vi.advanceTimersByTimeAsync(5_000);

  const reader = rules();
  // 285 such calls came to / in one millisecond: each read the vault's gate for itself
  expect(await Promise.all([rules(), rules(), rules()])).toEqual([[verb], [verb], [verb]]);
  expect(read).toHaveBeenCalledTimes(2);
  answers[1]({ rules: [verb, other] });
  expect(await reader).toEqual([verb, other]);
  expect(await rules()).toEqual([verb, other]);
  expect(read).toHaveBeenCalledTimes(2);
});

test("a read of old rules that never answers, as when its request has ended, is read again by the next call after the keeping time", async () => {
  vi.useFakeTimers();
  const answers: ((answer: { rules: ActRule[] }) => void)[] = [];
  const read = vi.fn(() => new Promise<{ rules: ActRule[] }>((answer) => answers.push(answer)));
  const rules = heldVerbRules(read, 5_000);
  const first = rules();
  answers[0]({ rules: [verb] });
  await first;
  await vi.advanceTimersByTimeAsync(5_000);

  void rules();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(await rules()).toEqual([verb]);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  const next = rules();
  expect(read).toHaveBeenCalledTimes(3);
  answers[2]({ rules: [other] });
  expect(await next).toEqual([other]);
});

test("a vault that answers no read: after 30 s with no read answered, no call takes the old rules without a read of its own", async () => {
  vi.useFakeTimers();
  const answers: ((answer: { rules: ActRule[] }) => void)[] = [];
  const read = vi.fn(() => new Promise<{ rules: ActRule[] }>((answer) => answers.push(answer)));
  const rules = heldVerbRules(read, 5_000, 30_000);
  const first = rules();
  answers[0]({ rules: [verb] });
  await first;

  // from 5 s on the vault answers nothing: one call in each 5 s reads, the calls beside it go on
  for (let seconds = 5; seconds < 30; seconds += 5) {
    await vi.advanceTimersByTimeAsync(5_000);
    void rules();
    expect(await rules()).toEqual([verb]);
  }
  expect(read).toHaveBeenCalledTimes(6);
  await vi.advanceTimersByTimeAsync(5_000);

  // 30 s: each call reads for itself and waits, though another call's read began just now
  void rules();
  let answered = false;
  const waits = rules().then((got) => {
    answered = true;
    return got;
  });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(read).toHaveBeenCalledTimes(8);
  expect(answered).toBe(false);
  answers[7]({ rules: [verb, other] });
  expect(await waits).toEqual([verb, other]);
  // a read answered: the calls beside one read go on again
  await vi.advanceTimersByTimeAsync(5_000);
  void rules();
  expect(await rules()).toEqual([verb, other]);
  expect(read).toHaveBeenCalledTimes(9);
});

test("a slow read that answers after a later read does not put its older rules back", async () => {
  vi.useFakeTimers();
  const answers: ((answer: { rules: ActRule[] }) => void)[] = [];
  const read = vi.fn(() => new Promise<{ rules: ActRule[] }>((answer) => answers.push(answer)));
  const rules = heldVerbRules(read, 5_000);
  const first = rules();
  answers[0]({ rules: [verb] });
  await first;
  await vi.advanceTimersByTimeAsync(5_000);

  const slow = rules();
  await vi.advanceTimersByTimeAsync(5_000);
  const later = rules();
  answers[2]({ rules: [verb, other] });
  expect(await later).toEqual([verb, other]);
  // the slow read began before a member added the second rule, and answers now
  answers[1]({ rules: [verb] });
  expect(await slow).toEqual([verb, other]);
  expect(await rules()).toEqual([verb, other]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(read).toHaveBeenCalledTimes(3);
});

test("a vault that cannot be reached after a read stops no call and lifts no rule: the last rules stand", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const read = vi
    .fn<() => Promise<{ rules: ActRule[] }>>()
    .mockResolvedValueOnce({ rules: [verb] })
    .mockRejectedValue(new Error("the vault is away"));
  const rules = heldVerbRules(read, 5_000);
  expect(await rules()).toEqual([verb]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await rules()).toEqual([verb]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await rules()).toEqual([verb]);
});

test("a vault that cannot be reached before the first read fails the call, and keeps no empty list: the next call reads again", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const read = vi
    .fn<() => Promise<{ rules: ActRule[] }>>()
    .mockRejectedValueOnce(new Error("the vault is away"))
    .mockResolvedValueOnce({ rules: [verb] });
  const rules = heldVerbRules(read, 5_000);
  await expect(rules()).rejects.toThrow("the vault is away");
  // no time passes: an empty list kept for 5 s would let every held verb run
  expect(await rules()).toEqual([verb]);
  expect(read).toHaveBeenCalledTimes(2);
});

test("the gate's answers are released when the kernel has read them: a rules read and an ask leave no session of the boundary open", async () => {
  const boundary = pretendBoundary();
  const gate = gateOf(() => boundary.egress);

  expect(await gate.verbRules()).toEqual([verb]);
  expect(boundary.open()).toBe(0);
  // an ask is answered and let go at once: the caller that waits is the next ask, not this answer
  expect(await gate.ask({ text: "an act's text" })).toEqual({ state: "free", facts: [] });
  expect(boundary.open()).toBe(0);
  expect(boundary).toMatchObject({ asked: 2, released: 2 });
});

/** The boundary's two calls of the gate, as Workers RPC answers them: an object that holds its
 *  call's session open until its disposer runs. */
function pretendBoundary() {
  let open = 0;
  const counts = { asked: 0, released: 0 };
  const held = <T extends object>(answer: T): T => {
    counts.asked += 1;
    open += 1;
    return Object.defineProperty(answer, Symbol.dispose, {
      value: () => {
        open -= 1;
        counts.released += 1;
      },
    });
  };
  return {
    egress: {
      actRules: async () => held({ locked: false, rules: [verb, mail] }),
      act: async () => held({ state: "free" as const, facts: [] }),
    },
    open: () => open,
    get asked() {
      return counts.asked;
    },
    get released() {
      return counts.released;
    },
  };
}

const verb = ActRule.parse({ verb: "itx.whatsapp.sendMessage" });
const mail = ActRule.parse({ verb: "email.send" });
const other = ActRule.parse({ verb: "itx.slack.postMessage" });
