import { expect, test, vi } from "vitest";
import { loadedCallMethod, warnIfLoadedCallHung } from "./worker-loader.ts";

test("loadedCallMethod names the first step and joins a second after a getter without args", () => {
  expect(loadedCallMethod("fetch")).toBe("fetch");
  expect(loadedCallMethod([["list", { secret: "x" }]])).toBe("list");
  expect(loadedCallMethod(["sub", ["doWork", "secret"]])).toBe("sub.doWork");
  expect(loadedCallMethod(["sub", "leaf", ["deep"]])).toBe("sub.leaf");
  expect(loadedCallMethod(["prop"])).toBe("prop");
  expect(loadedCallMethod(["sub", ["", "arg"]])).toBe("sub");
  expect(loadedCallMethod([])).toBe("");
});

test("warnIfLoadedCallHung logs once and rethrows the same error only on 'code had hung'", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const hung = new Error(
      "The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response",
    );
    expect(() =>
      warnIfLoadedCallHung({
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
    const other = new Error("ordinary failure");
    expect(() =>
      warnIfLoadedCallHung({ steps: "fetch", where: "workers.get" })(other),
    ).toThrow(other);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});
