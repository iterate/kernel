import { expect, test } from "vitest";
import { tracingRoot } from "./telemetry.ts";

type FakeSpan = {
  name: string;
  parent: string | null;
  attrs: Record<string, string | number | boolean | undefined>;
  ended: boolean;
  endOrder: number | null;
};

function fakeTracing() {
  const created: FakeSpan[] = [];
  const stack: FakeSpan[] = [];
  let endSeq = 0;
  const tracing = {
    startActiveSpan<T, A extends unknown[]>(
      name: string,
      cb: (span: Span, ...args: A) => T,
      ...args: A
    ): T {
      const rec: FakeSpan = {
        name,
        parent: stack.at(-1)?.name ?? null,
        attrs: {},
        ended: false,
        endOrder: null,
      };
      created.push(rec);
      stack.push(rec);
      const span = {
        setAttribute(k: string, v: string | number | boolean) {
          rec.attrs[k] = v;
          return span;
        },
        setAttributes(a: Record<string, string | number | boolean | undefined>) {
          Object.assign(rec.attrs, a);
          return span;
        },
        updateName(next: string) {
          rec.name = next;
          return span;
        },
        end() {
          rec.ended = true;
          rec.endOrder = ++endSeq;
        },
      } as unknown as Span;
      try {
        return cb(span, ...args);
      } finally {
        stack.pop();
      }
    },
  };
  return { created, tracing };
}

test("tracingRoot opens nested spans, stamps iterate.path, updates and ends innermost-first", async () => {
  const { created, tracing } = fakeTracing();
  const root = tracingRoot("/work/a", {}, () => tracing);
  const id = await root.startSpan([
    { name: "outer", attributes: { "iterate.path": "/spoofed", a: 1 } },
    { name: "inner", attributes: { b: "two" } },
  ]);
  expect(id).toBeTruthy();
  expect(created[0]?.parent).toBeNull();
  expect(created[1]?.parent).toBe("outer");
  expect(created[0]?.attrs["iterate.path"]).toBe("/work/a");
  expect(created[1]?.attrs["iterate.path"]).toBe("/work/a");

  await root.updateSpan(id, { name: "inner-renamed", attributes: { c: true } });
  expect(created[1]?.name).toBe("inner-renamed");
  expect(created[1]?.attrs.c).toBe(true);

  await root.endSpan(id, { attributes: { d: 4 }, errorType: "boom" });
  expect(created[1]?.attrs.d).toBe(4);
  expect(created[0]?.attrs["error.type"]).toBe("boom");
  expect(created[1]?.attrs["error.type"]).toBe("boom");
  expect(created[1]?.endOrder).toBe(1);
  expect(created[0]?.endOrder).toBe(2);
});

test("tracingRoot returns empty id and no-ops when host tracing is absent", async () => {
  const root = tracingRoot("/work/b", {}, () => undefined);
  const id = await root.startSpan({ name: "op" });
  expect(id).toBe("");
  await root.updateSpan(id, { name: "x" });
  await root.endSpan(id, { errorType: "err" });
});
