import { RESERVED_SEGMENT_NAMES } from "iterate/expression";

/** Prototype members are what Workers RPC and capnweb traverse. A reserved name such as `then` is
 *  skipped: a thenable connection would be adopted as a promise and never settle. */
export function subclassWithMethods<Base extends abstract new (...args: never[]) => object>(
  base: Base,
  names: string[],
  call: (self: InstanceType<Base>, name: string, input: unknown) => unknown,
): Base {
  const Subclass = class extends (base as abstract new (...args: never[]) => object) {};
  for (const name of names) {
    if (
      RESERVED_SEGMENT_NAMES.has(name) ||
      name in Subclass.prototype ||
      !/^[A-Za-z_$][\w$]*$/.test(name)
    )
      continue;
    Object.defineProperty(Subclass.prototype, name, {
      value(this: InstanceType<Base>, input?: unknown) {
        return call(this, name, input);
      },
      writable: true,
      configurable: true,
    });
  }
  return Subclass as unknown as Base;
}
