import { keySortedForPrint } from "iterate/expression";

/** What a kept connection holds: `"socket"` is let go at the pins' release; `"kept socket"` stays
 *  until its holder closes it, and keeps the actor resident and billed while its socket is open. */
export type ConnectionHolds = "nothing" | "socket" | "kept socket";

type Live = { connection: Promise<unknown>; holds: ConnectionHolds; socketOpen: boolean };

export class Connections {
  readonly #live = new Map<string, Live>();

  /** `open` is told when a kept socket opens and closes, so that a closed one keeps nothing. */
  memoized<T>(
    key: unknown[],
    holds: ConnectionHolds,
    open: (socketChanged: (open: boolean) => void) => Promise<T>,
  ): Promise<T> {
    const memoKey = JSON.stringify(key, keySortedForPrint);
    let connection = this.#live.get(memoKey)?.connection as Promise<T> | undefined;
    if (!connection) {
      const live: Live = { connection: Promise.resolve(), holds, socketOpen: false };
      connection = open((socketOpen) => {
        live.socketOpen = socketOpen;
      });
      live.connection = connection;
      this.#live.set(memoKey, live);
      connection.catch(() => {
        if (this.#live.get(memoKey) === live) this.#live.delete(memoKey);
      });
    }
    return connection;
  }

  // An open socket keeps the actor resident, like a borrowed stub; an HTTP client does not.
  holdsOpenSocket(): boolean {
    return [...this.#live.values()].some((c) => c.holds === "socket");
  }

  keepsOpenSocket(): boolean {
    return [...this.#live.values()].some((c) => c.holds === "kept socket" && c.socketOpen);
  }

  // A close that throws is only logged: the far end is any server a caller connected to.
  release(): void {
    for (const [memoKey, { connection, holds }] of this.#live) {
      if (holds === "kept socket") continue;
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
