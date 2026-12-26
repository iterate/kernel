import { expect, test, vi } from "vitest";
import { installDebug } from "./debug.ts";

test("debug opens by chord or stationary two-finger hold, cancels on motion and copies the latest facts", async () => {
  vi.useFakeTimers();
  const target = new EventTarget();
  const showModal = vi.fn(), writeText = vi.fn();
  let children: any[] = [];
  const emit = (name: string, props = {}) => target.dispatchEvent(Object.assign(new Event(name), props));
  try {
    vi.stubGlobal("window", target);
    vi.stubGlobal("navigator", { clipboard:{ writeText } });
    vi.stubGlobal("document", {
      body:{ appendChild() {} },
      createElement: () => ({ style:{}, showModal, replaceChildren(...args: unknown[]) { children = args; } }),
    });
    let state = "offline";
    installDebug(() => state);
    const chord = {code:"KeyI", shiftKey:true, ctrlKey:true, metaKey:false};
    emit("keydown", chord);
    emit("touchstart", {touches:[{},{}]});
    emit("touchmove");
    vi.advanceTimersByTime(1600);
    expect(showModal).not.toHaveBeenCalled();
    emit("keydown", {...chord, altKey:true});
    expect(children[1].textContent).toBe("offline");
    state = "connected";
    emit("touchstart", {touches:[{},{}]});
    vi.advanceTimersByTime(1500);
    expect(showModal).toHaveBeenCalledTimes(2);
    await children[2].onclick();
    expect(writeText).toHaveBeenCalledWith("connected");
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
