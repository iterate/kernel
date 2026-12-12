import { describe, expect, it } from "vitest";
import { CHROME_SVG, clientTile, knownMarkOf } from "./client-mark.ts";
import { consentPage } from "./pages.ts";

describe("client marks and consent header", () => {
  it("recognises Chrome extensions by their chromiumapp.org redirect host", () => {
    const ext = {
      name: "iterate Chrome extension",
      redirectUri: "https://miplldbnkopaghnkiebdkefnmokobeco.chromiumapp.org/callback",
      redirectHost: "miplldbnkopaghnkiebdkefnmokobeco.chromiumapp.org",
    };
    expect(knownMarkOf(ext)).toBe("chrome");
    expect(clientTile(ext)).toBe(
      `<div class="tile" data-client-mark="known" data-client="chrome">${CHROME_SVG}</div>`,
    );

    // A non-extension host cannot claim the Chrome mark by name or suffix trickery
    expect(
      knownMarkOf({
        name: "Chrome extension",
        redirectUri: "https://evil-chromiumapp.org/callback",
        redirectHost: "evil-chromiumapp.org",
      }),
    ).toBeNull();
    expect(
      knownMarkOf({
        name: "Chrome extension",
        redirectUri: "https://chromiumapp.org.evil.example/callback",
        redirectHost: "chromiumapp.org.evil.example",
      }),
    ).toBeNull();
  });

  it("shows the mind and client tile joined on every consent page", async () => {
    const chromeHtml = await consentPage({
      details: {
        clientId: "ext-1",
        clientName: "iterate Chrome extension",
        redirectUri: "https://miplldbnkopaghnkiebdkefnmokobeco.chromiumapp.org/callback",
        redirectHost: "miplldbnkopaghnkiebdkefnmokobeco.chromiumapp.org",
        redirectIsLoopback: false,
        scope: ["iterate"],
      },
      handle: "h1",
      email: "jonas@nustom.com",
      mind: "iterate.iterate.com",
      resource: "its API",
      here: "/authorize",
      headers: new Headers(),
    }).text();

    expect(chromeHtml).toContain('<div class="asks">');
    expect(chromeHtml).toContain('<span class="joins" aria-hidden="true"></span>');
    expect(chromeHtml).toContain('data-client-mark="known" data-client="chrome"');
    expect(chromeHtml).toContain(CHROME_SVG);

    const unknownHtml = await consentPage({
      details: {
        clientId: "app-1",
        clientName: "Custom Tool",
        redirectUri: "https://tool.example/cb",
        redirectHost: "tool.example",
        redirectIsLoopback: false,
        scope: ["iterate"],
      },
      handle: "h2",
      email: "jonas@nustom.com",
      mind: "iterate.iterate.com",
      resource: "its API",
      here: "/authorize",
      headers: new Headers(),
    }).text();

    expect(unknownHtml).toContain('<div class="asks">');
    expect(unknownHtml).toContain('<div class="tile" data-client-mark="initials">CU</div>');
  });
});
