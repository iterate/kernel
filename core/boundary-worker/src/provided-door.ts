import { RpcTarget } from "capnweb";
import { codedError, releasedAnswer } from "iterate/lib";

type Methods = Record<string, (...args: unknown[]) => unknown>;

// Wraps Door for an external mind: rejects after session close and calls `releasedAnswer` so
// capnweb does not leak the vault's RPC session for the lifetime of the socket.
export class ProvidedDoor extends RpcTarget {
  readonly #door: Methods;
  readonly #sessionIsOpen: () => boolean;

  constructor(door: object, sessionIsOpen: () => boolean) {
    super();
    this.#door = door as Methods;
    this.#sessionIsOpen = sessionIsOpen;
  }

  static {
    // Sit above RpcTarget.prototype so `instanceof RpcTarget` still holds.
    const base: object = Object.getPrototypeOf(ProvidedDoor.prototype);
    Object.setPrototypeOf(
      ProvidedDoor.prototype,
      new Proxy(Object.create(base), {
        get(target, name, receiver) {
          if (typeof name === "symbol" || name === "then" || name === "dup" || name in target)
            return Reflect.get(target, name, receiver);
          return function (this: ProvidedDoor, ...args: unknown[]) {
            if (!this.#sessionIsOpen())
              throw codedError("FORBIDDEN", "the session that was given this door has ended");
            return releasedAnswer(this.#door[name]!(...args) as PromiseLike<unknown>);
          };
        },
      }),
    );
  }
}
