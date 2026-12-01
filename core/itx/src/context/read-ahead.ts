// A READ BEGUN BEFORE THE CALL THAT WAITS FOR IT. A context that was quiet for longer than its
// reads are kept (the vault's verb rules, ../host.ts `acts`: 5 s) reads them again on its next
// call, and the call waits for the round trip. What tells the context that a call is on its way
// (`IterateContextDurableObject.rulesSnapshot`: a caller reads a context's table, then calls it)
// begins the read, and the call that arrives takes it: the read is the one the call would have
// made, begun earlier.
//
// ONE CALL TAKES A READ, and only while it has not answered: an answered read is the reader's own
// to keep or to drop, and a call beside the taker asks the reader as it did before. A read that
// has not answered after `READ_AHEAD_MS` is taken by no call: it may never answer.
export const READ_AHEAD_MS = 1_000;

export class ReadAhead<T> {
  #ahead: { reading: Promise<T>; since: number } | undefined;

  begin(read: () => Promise<T>): void {
    if (this.#ahead) return;
    const reading = read();
    const ahead = { reading, since: Date.now() };
    this.#ahead = ahead;
    const answered = () => {
      if (this.#ahead === ahead) this.#ahead = undefined;
    };
    // a read that fails and that no call took fails nothing
    reading.then(answered, answered);
  }

  take(): Promise<T> | undefined {
    const ahead = this.#ahead;
    this.#ahead = undefined;
    return ahead && Date.now() - ahead.since < READ_AHEAD_MS ? ahead.reading : undefined;
  }
}
