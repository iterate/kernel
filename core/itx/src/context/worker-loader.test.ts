import { expect, test, vi } from "vitest";
import { codedError, thrownAsAnswer } from "iterate/lib";
import { awaitLoadedCall, loadedCallMethod, warnOnLoadedCallError } from "./worker-loader.ts";

test("loadedCallMethod names the first step and joins a second after a getter without args", () => {
  expect(loadedCallMethod("fetch")).toBe("fetch");
  expect(loadedCallMethod([["list", { secret: "x" }]])).toBe("list");
  expect(loadedCallMethod(["sub", ["doWork", "secret"]])).toBe("sub.doWork");
  expect(loadedCallMethod(["sub", "leaf", ["deep"]])).toBe("sub.leaf");
  expect(loadedCallMethod(["prop"])).toBe("prop");
  expect(loadedCallMethod(["sub", ["", "arg"]])).toBe("sub");
  expect(loadedCallMethod([])).toBe("");
});

test("warnOnLoadedCallError and awaitLoadedCall warn on hung or missing method, dispose, and stay quiet on user throws", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const hung = new Error(
      "The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response",
    );
    expect(() =>
      warnOnLoadedCallError({
        steps: ["api", ["ping", "secret-arg"]],
        callerPath: "/rooms/a",
        where: 'facet "frame"',
        loaderId: '["p","s","m"]',
      })(hung),
    ).toThrow(hung);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({
      event: "loaded-worker.call-hung",
      method: "api.ping",
      callerPath: "/rooms/a",
      where: 'facet "frame"',
      loaderId: '["p","s","m"]',
    });

    warn.mockClear();
    const disposeEnvelope = vi.fn();
    const noMethod = Object.assign(
      thrownAsAnswer(codedError("NOT_A_METHOD", "nopeProbe is no method Workers RPC would reach")),
      { [Symbol.dispose]: disposeEnvelope },
    );
    await expect(
      awaitLoadedCall(Promise.resolve(noMethod), {
        steps: "nopeProbe",
        callerPath: "/rooms/a",
        where: "workers.get",
        loaderId: '["p","s"]',
      }),
    ).rejects.toMatchObject({ code: "NOT_A_METHOD", remote: true });
    expect(disposeEnvelope).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({
      event: "loaded-worker.no-method",
      method: "nopeProbe",
      callerPath: "/rooms/a",
      where: "workers.get",
      loaderId: '["p","s"]',
    });

    warn.mockClear();
    const disposeRejected = vi.fn();
    const rejected = Object.assign(Promise.reject(new TypeError("null")), { [Symbol.dispose]: disposeRejected });
    await expect(awaitLoadedCall(rejected, { steps: "onEvent", where: "workers.get" })).rejects.toThrow(TypeError);
    expect(disposeRejected).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});
