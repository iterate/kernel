import { describe, expect, it } from "vitest";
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
});
