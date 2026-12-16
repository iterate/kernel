import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { applicationOrigin, applicationPage } from "./application.ts";

const mind = { controlPlaneHostname: "iterate.example.org", zones: ["example.org"] };
const frame = "https://view.example.org";
const issuer = "https://iterate.example.org";

describe("application launcher", () => {
  it("only embeds another HTTPS origin in the mind", () => {
    expect(applicationOrigin(frame + "/", mind)).toBe(frame);
    for (const raw of [null, "", issuer, issuer + "/", issuer + "./", frame + ".other.org",
      "http://view.example.org", frame + ":81", frame + "/app", frame + "#hash",
      "https://me@view.example.org", "https://example.org.evil.example", "https://view.example.org."])
      expect(applicationOrigin(raw, mind), String(raw)).toBeNull();
  });
  it("the kernel document may not itself be framed or cached", async () => {
    const answer = applicationPage(frame, issuer, true, false);
    expect(answer.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(answer.headers.get("content-security-policy")).toContain("frame-src " + frame);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    expect(await answer.text()).not.toContain("<script src=");
    expect(applicationPage(frame, issuer, false, true).body).toBeNull();
  });
  it("fits the keyboard, preserves pinch zoom and offers recovery until the live frame connects", async () => {
    const html = await applicationPage(frame, issuer, true, false).text();
    const script = html.match(/<script nonce="[^"]+">([^]*?)<\/script>/)![1]!;
    const viewport = Object.assign(new EventTarget(), { scale: 1, height: 830 });
    const child = { style: { height: "" }, src: "", contentWindow: { postMessage: vi.fn() } };
    const help = { hidden: true };
    const classes = new Set<string>();
    const opening = { classList: {
      toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); },
      contains: (name: string) => classes.has(name),
      remove: (name: string) => classes.delete(name),
    } };
    const scrollTo = vi.fn();
    const replaceState = vi.fn();
    const handlers: Record<string, (e: unknown) => void> = {};
    let timeout = () => {};
    const location = new URL("/?name=/other&code=callback#name=/agents/a&dock=chat", issuer);
    const page = {
      title: "Iterate",
      body: { append() {} }, createElement: () => child, querySelector: () => help,
      getElementById: (id: string) => id === "opening" ? opening : {}, addEventListener() {},
    };
    vm.runInNewContext(script, {
      URL, URLSearchParams, location, history: { replaceState },
      window: { visualViewport: viewport, scrollTo },
      setTimeout(fn: () => void) { timeout = fn; return 1; }, clearTimeout() { timeout = () => {}; },
      addEventListener(type: string, fn: (e: unknown) => void) { handlers[type] = fn; },
      document: page,
    });
    expect(child.src).toBe(frame + "/#name=/agents/a&dock=chat");
    location.hash = "#name=/room&view=notes&call=join&dock=chat";
    handlers.hashchange!({});
    expect(child.contentWindow.postMessage).toHaveBeenCalledWith({
      type: "iterate:open", href: frame + "/" + location.hash,
    }, frame);
    expect(child.style.height).toBe("830px");
    viewport.height = 465;
    viewport.dispatchEvent(new Event("resize"));
    expect(child.style.height).toBe("465px");
    scrollTo.mockClear();
    viewport.scale = 2;
    viewport.height /= 2;
    viewport.dispatchEvent(new Event("resize"));
    expect(child.style.height).toBe("465px");
    expect(scrollTo).not.toHaveBeenCalled();

    const badge = (count: unknown, origin = frame, source: object = child.contentWindow) =>
      handlers.message!({ origin, source, data: { type: "iterate:attention", count } });
    badge(1, issuer);
    badge(1, frame, {});
    badge(-1);
    badge("arbitrary title");
    expect(page.title).toBe("Iterate");
    badge(2);
    expect(page.title).toBe("(2) Iterate");
    badge(100);
    expect(page.title).toBe("(99+) Iterate");
    badge(0);
    expect(page.title).toBe("Iterate");

    const data = { type: "iterate:location", href: frame + "/#name=/agents/b&view=canvas" };
    const invalid = [
      "/sessions", "/secrets", "/sign-in", "/oauth2/auth", "/api", "/mcp",
      "/~/agents/b", "/?code=callback", "/?name=/other#dock=chat",
    ];
    for (const href of [issuer + "/", ...invalid.map(path => frame + path)]) {
      handlers.message!({ origin: frame, source: child.contentWindow, data: { ...data, href } });
    }
    handlers.message!({ origin: issuer, source: child.contentWindow, data });
    handlers.message!({ origin: frame, source: {}, data });
    timeout();
    expect(help.hidden).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
    handlers.message!({ origin: frame, source: child.contentWindow, data });
    timeout();
    expect(help.hidden).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/#name=/agents/b&view=canvas");
    handlers.message!({ origin: frame, source: child.contentWindow, data: { ...data, href: frame + "/" } });
    expect(replaceState).toHaveBeenLastCalledWith(null, "", "/");

    // The first document can report a location and then redirect. Only
    // content in the returning frame should end its loading indication.
    const send = (data: unknown, origin = frame, source: object = child.contentWindow) =>
      handlers.message!({ origin, source, data });
    send({ type: "iterate:ready" });
    expect(classes.has("active")).toBe(false);
    for (let document = 0; document < 2; document++) {
      send({ type: "iterate:ready", opening: true });
      expect(child.contentWindow.postMessage).toHaveBeenLastCalledWith({ type: "iterate:attached", opening: true }, frame);
      send(data);
      expect(classes.has("active")).toBe(true);
    }
    send({ type: "iterate:drawn" }, issuer);
    send({ type: "iterate:drawn" }, frame, {});
    expect(classes.has("active")).toBe(true);
    send({ type: "iterate:drawn" });
    expect(classes.has("active")).toBe(false);
  });
});
