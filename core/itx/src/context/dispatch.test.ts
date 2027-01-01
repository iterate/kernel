import { RpcStub } from "cloudflare:workers";
import { InvokeHandle } from "iterate/expression";
import { expect, test, vi } from "vitest";
import { IterateContextRpcTarget, type IterateContextNamespace } from "../iterate-context.ts";
import { SessionTeardown } from "../session.ts";
import { itxAnswerDetachedFromSession, itxHandleReferenceOf, LookupHandle, rpcSuccess } from "./dispatch.ts";

test("an RPC success releases the original receiver exactly once, only for disposable results", () => {
  const dispose = vi.fn();
  const stub = Object.create(RpcStub.prototype, { [Symbol.dispose]: { value: dispose } });
  const result = rpcSuccess(stub);
  expect(result.data).toBe(stub);
  expect(result.forwardedStub).toBe(true);
  expect(rpcSuccess({ [Symbol.dispose]() {} }).forwardedStub).toBe(false);
  expect(dispose).not.toHaveBeenCalled();
  result[Symbol.dispose]!();
  result[Symbol.dispose]!();
  expect(dispose.mock.contexts).toEqual([stub]);
  for (const value of [undefined, null, 1, { data: "ok" }])
    expect(Symbol.dispose in rpcSuccess(value)).toBe(false);
});
import { FACET_LINE_KEY } from "./facet-line.ts";
import { DurableObjectNameCodec } from "./paths.ts";

test("authenticate hands the caller the same live target without looking up a facet line", async () => {
  const dispose = vi.fn();
  const target = Object.create(RpcStub.prototype, {
    [Symbol.dispose]: { value: dispose },
    [FACET_LINE_KEY]: { get() { throw Error("probed a remote property"); } },
  });
  const namespace = {
    getByName: () => ({ invokeSafe: async () => ({ ok: true, data: target }) }),
  } as unknown as IterateContextNamespace;
  const itx = new IterateContextRpcTarget(
    namespace, DurableObjectNameCodec.address("/"), new SessionTeardown(), () => {},
    { principal: null }, undefined, true,
  );
  const api = await itx.invoke(["itx", "facets", ["get", "counter"], ["authenticate"]]);
  expect(api).toBe(target);
  expect(dispose).not.toHaveBeenCalled();
  target[Symbol.dispose]();
  expect(dispose).toHaveBeenCalledOnce();
});

test("a live result after authenticate is still the object the caller opened", () => {
  const dispose = vi.fn();
  const target = Object.create(RpcStub.prototype, { [Symbol.dispose]: { value: dispose } });
  expect(itxAnswerDetachedFromSession(target, "itx.app.authenticate().open()")).toBe(target);
  expect(dispose).not.toHaveBeenCalled();
  target[Symbol.dispose]();
  expect(dispose).toHaveBeenCalledOnce();
});

test("only expression lookups are rebound to the caller's original path", () => {
  const expression = ["itx", "facets", ["get", "counter"]] as const;
  const inner = itxHandleReferenceOf(["itx", "builtins", "facets", ["get", "counter"]]);
  const call = 'itx.facets.get("counter")';
  for (const handle of [inner, new LookupHandle(() => {})]) {
    expect(itxAnswerDetachedFromSession(handle, call)).toEqual({ $itxHandleExpression: expression });
  }
  const live = new InvokeHandle(() => {});
  expect(itxAnswerDetachedFromSession(live, call)).toBe(live);
});

test("plain data is copied and its call is released", () => {
  const dispose = vi.fn();
  const result = { value: 1, [Symbol.dispose]: dispose };
  const answer = itxAnswerDetachedFromSession(result, "itx.app.read()");
  expect(answer).toEqual({ value: 1 });
  expect(answer).not.toBe(result);
  expect(dispose).toHaveBeenCalledOnce();
});
