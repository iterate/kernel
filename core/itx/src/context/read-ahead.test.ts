import { expect, test, vi } from "vitest";
import { READ_AHEAD_MS, ReadAhead } from "./read-ahead.ts";

test("one call takes a read that has not answered, and the call beside it takes none", async () => {
  const ahead = new ReadAhead<string>();
  let answer!: (rules: string) => void;
  let reads = 0;
  const read = () => {
    reads += 1;
    return new Promise<string>((resolve) => (answer = resolve));
  };
  ahead.begin(read);
  // a read is begun once while it has not answered
  ahead.begin(read);
  expect(reads).toBe(1);

  const taken = ahead.take();
  expect(ahead.take()).toBeUndefined();
  answer("the rules");
  expect(await taken).toBe("the rules");
});

test("a read that answered is no call's to take, whether it answered or failed", async () => {
  const ahead = new ReadAhead<string>();
  ahead.begin(async () => "the rules");
  await Promise.resolve();
  await Promise.resolve();
  expect(ahead.take()).toBeUndefined();

  // a failed read that no call took rejects nothing
  ahead.begin(async () => {
    throw new Error("the vault is away");
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ahead.take()).toBeUndefined();
});

test("the call that takes a failed read gets its failure", async () => {
  const ahead = new ReadAhead<string>();
  let fail!: (error: Error) => void;
  ahead.begin(() => new Promise<string>((_, reject) => (fail = reject)));
  const taken = ahead.take();
  fail(new Error("the vault is away"));
  await expect(taken).rejects.toThrow("the vault is away");
});

test("a read that has not answered for too long is taken by no call", () => {
  vi.useFakeTimers();
  try {
    const ahead = new ReadAhead<string>();
    ahead.begin(() => new Promise<string>(() => {}));
    vi.advanceTimersByTime(READ_AHEAD_MS);
    expect(ahead.take()).toBeUndefined();
    // and the next read is begun
    let reads = 0;
    ahead.begin(async () => `${(reads += 1)}`);
    expect(reads).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
