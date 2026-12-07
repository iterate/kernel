import { keySortedForPrint } from "iterate/expression";

export class Connections {
  readonly #live = new Map<string, Promise<unknown>>();

  memoized<T>(key: unknown[], open: () => Promise<T>): Promise<T> {
    const memoKey = JSON.stringify(key, keySortedForPrint);
    let connection = this.#live.get(memoKey) as Promise<T> | undefined;
    if (!connection) {
      connection = open();
      this.#live.set(memoKey, connection);
      const pending = connection;
      connection.catch(() => {
        if (this.#live.get(memoKey) === pending) this.#live.delete(memoKey);
      });
    }
    return connection;
  }

  release(): void {
    for (const [memoKey, connection] of this.#live) {
      this.#live.delete(memoKey);
      void connection
        .then((c) => {
          const held = c as { close?: () => unknown; [Symbol.dispose]?: () => void };
          return held.close ? held.close() : held[Symbol.dispose]?.();
        })
        .catch((error: unknown) =>
          console.warn({
            event: "library.connection-close-failed",
            memoKey,
            message: String(error),
          }),
        );
    }
  }
}
