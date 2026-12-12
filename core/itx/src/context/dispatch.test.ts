import { RpcStub } from "cloudflare:workers";
import { expect, test, vi } from "vitest";
import { IterateContextRpcTarget, type IterateContextNamespace } from "../iterate-context.ts";
import { SessionTeardown } from "../session.ts";
import { itxAnswerDetachedFromSession, itxHandleReferenceOf } from "./dispatch.ts";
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

test("a call after authenticate still detaches its answer", () => {
  const dispose = vi.fn();
  const target = Object.create(RpcStub.prototype, { [Symbol.dispose]: { value: dispose } });
  const call = "itx.app.authenticate().open()";
  expect(itxAnswerDetachedFromSession(target, call)).toEqual(
    itxHandleReferenceOf(["itx", "app", ["authenticate"], ["open"]]),
  );
  expect(dispose).toHaveBeenCalledOnce();
});
