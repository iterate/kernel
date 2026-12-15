import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { applicationOrigin, applicationPage, applicationPath } from "./application.ts";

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
  it("keeps all account, protocol and secret routes out of app history", () => {
    for (const path of ["/sessions", "/secrets", "/sign-in", "/oauth2/auth", "/api", "/mcp"]) {
      expect(applicationPath(path)).toBe(false);
      expect(applicationPath("/~" + path)).toBe(true);
    }
    expect(applicationPath("/")).toBe(true);
    expect(applicationPath("/~secrets")).toBe(false);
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
    const scrollTo = vi.fn();
    const replaceState = vi.fn();
    const handlers: Record<string, (e: unknown) => void> = {};
    let timeout = () => {};
    vm.runInNewContext(script, {
      URL, URLSearchParams, location: new URL("/~/agents/a#dock=chat", issuer), history: { replaceState },
      window: { visualViewport: viewport, scrollTo },
      setTimeout(fn: () => void) { timeout = fn; return 1; }, clearTimeout() { timeout = () => {}; },
      addEventListener(type: string, fn: (e: unknown) => void) { handlers[type] = fn; },
      document: {
        body: { append() {} }, createElement: () => child, querySelector: () => help,
        getElementById: () => ({}), addEventListener() {},
      },
    });
    expect(child.src).toBe(frame + "/agents/a#dock=chat");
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

    const data = { type: "iterate:location", href: frame + "/agents/b?view=canvas" };
    handlers.message!({ origin: issuer, source: child.contentWindow, data });
    handlers.message!({ origin: frame, source: {}, data });
    timeout();
    expect(help.hidden).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
    handlers.message!({ origin: frame, source: child.contentWindow, data });
    timeout();
    expect(help.hidden).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/~/agents/b?view=canvas");
  });
});
