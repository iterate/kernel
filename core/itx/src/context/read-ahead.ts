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
    reading.then(answered, answered);
  }

  take(): Promise<T> | undefined {
    const ahead = this.#ahead;
    this.#ahead = undefined;
    return ahead && Date.now() - ahead.since < READ_AHEAD_MS ? ahead.reading : undefined;
  }
}
