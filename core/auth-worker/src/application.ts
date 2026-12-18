import { controlPlaneOriginOf, type MindConfig, zoneOf } from "iterate/mind-config";

type Domain = Pick<MindConfig, "controlPlaneHostname" | "zones">;

// The account origin only runs kernel code. A mind opts into the launcher
// by naming a separate HTTPS origin under its own zone in its profile.
export function applicationOrigin(raw: string | null | undefined, config: Domain) {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" && !url.port && !url.hostname.endsWith(".") &&
    (raw === url.origin || raw === url.origin + "/") &&
    url.origin !== controlPlaneOriginOf(config) && zoneOf(config, url.hostname)
    ? url.origin : null;
}

// One frame for the life of the tab. The child owns history, so a navigation
// creates only one entry. Mirror the current address on the parent, including
// after Back. Only the fragment travels between the two roots.
export function applicationPage(origin: string, issuer: string, signedIn: boolean, head: boolean) {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>Iterate</title>
<link rel="preconnect" href="${origin}">
<link rel="icon" href="${origin}/icon.svg">
<style nonce="${nonce}">html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}body{overflow:hidden;background:#f6f7f9}
#opening{position:fixed;inset:0;margin:auto;z-index:1;pointer-events:none;visibility:hidden;fill:#0a0a0a}
@media(prefers-color-scheme:dark){body{background:#17181d}#opening{fill:#fff}}
#opening.active{animation:show 0s .2s forwards}
@keyframes show{to{visibility:visible}}
@media(prefers-reduced-motion:no-preference){
  #opening.active path{transform-origin:center;animation:breath 2s ease-in-out .2s infinite}
  @keyframes breath{50%{opacity:.5;transform:scale(.9)}}
}
aside{position:fixed;bottom:max(12px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);padding:8px 12px;width:max-content;max-width:90%;box-sizing:border-box;background:white;color:#18181b;border:1px solid #ddd;border-radius:14px;font:14px system-ui;box-shadow:0 2px 12px #0001}
button{font:inherit;font-weight:600;background:none;color:inherit;border:0;padding:10px;cursor:pointer}
</style>
</head><body>
<svg id="opening" width="40" height="40" viewBox="50 50 400 400" role="status" aria-label="Loading"><path d="M265 170l25 0-4 17-10 46-5 27-7 33-6 27-7 33-2 12 0 7 1 0 3 0 7-2 6-4 9-9 8-8 4-4 2 1 6 5 13 9-1 2-4 6-6 8-5 7-5 5-5 5-6 7-4 3-5 4-4 3-6 4-9 4-10 3-6 0-8 0-7-1-5-1-6-2-5-4-4-5-4-7-2-6 0-5 0-6 3-19 6-29 7-35 17-78 1-7 0-9 0-2-3-1-3-1-13 1-10 1-3 0 0-26 1-3 65-5 6-1ZM265 78l4 0 7 1 6 2 5 3 5 4 3 5 2 4 2 9 1 8-1 4 0 4-2 7-3 6-4 4-4 3-4 2-4 1-4 1-6 0-7 0-7-1-5-1-5-3-4-3-3-5-3-6-2-6 0-3 0-9 1-7 2-6 3-6 2-4 7-4 6-2 7-2 5 0Z"/></svg>
<aside hidden role="status">Still connecting… <button id="retry">Reload</button><button id="login">Sign in</button></aside>
<script nonce="${nonce}">
const app = ${JSON.stringify(origin)};
const frame = document.createElement("iframe");
frame.title = "Iterate";
frame.allow = "microphone; camera; display-capture; autoplay; fullscreen; clipboard-write; picture-in-picture";
function signIn() {
  location.replace("/sign-in?" + new URLSearchParams({next: location.href}));
}
function target() {
  return app + "/" + location.hash;
}
const initial = target();
const ticket = new URLSearchParams(location.hash.slice(1)).has("ticket");
if (!${signedIn} && !ticket) {
  signIn();
} else {
  // Only the outer document sees the space left by the on-screen keyboard.
  const viewport = window.visualViewport;
  if (viewport) {
    const fit = () => {
      frame.style.height = Math.round(viewport.height * viewport.scale * 100) / 100 + "px";
      if (viewport.scale <= 1) window.scrollTo(0, 0);
    };
    viewport.addEventListener("resize", fit);
    addEventListener("pageshow", fit);
    document.addEventListener("visibilitychange", fit);
    fit();
  }
  // A blocked module or sign-in page can't report a failed launch to its parent.
  const help = document.querySelector("aside");
  const opening = document.getElementById("opening");
  const timer = setTimeout(() => { help.hidden = false; }, 12000);
  function connected() {
    clearTimeout(timer);
    help.hidden = true;
  }
  document.getElementById("retry").onclick = () => location.reload();
  document.getElementById("login").onclick = signIn;
  addEventListener("message", event => {
    if (event.origin !== app || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type === "iterate:ready") {
      // A fresh tab can visit two app documents during sign-in. Both attach,
      // but only the one that draws content should end the same opening wait.
      const loading = message.opening === true;
      opening.classList.toggle("active", loading);
      if (ticket && !loading) connected();
      return frame.contentWindow.postMessage({type: "iterate:attached", opening: loading}, app);
    }
    if (message?.type === "iterate:drawn") {
      opening.classList.remove("active");
      connected();
      return;
    }
    if (message?.type === "iterate:sign-in") return signIn();
    // The frame can badge the tab without supplying a title or message content.
    if (message?.type === "iterate:attention") {
      const count = message.count;
      if (Number.isSafeInteger(count) && count >= 0)
        document.title = count ? "(" + (count > 99 ? "99+" : count) + ") Iterate" : "Iterate";
      return;
    }
    if (message?.type !== "iterate:location" || typeof message.href !== "string" || !URL.canParse(message.href)) return;
    const url = new URL(message.href);
    if (url.origin !== app || url.username || url.password || url.pathname !== "/" || url.search) return;
    if (!opening.classList.contains("active")) connected();
    const next = "/" + url.hash;
    if (next !== location.pathname + location.search + location.hash) history.replaceState(null, "", next);
  });
  addEventListener("hashchange", () => frame.contentWindow.postMessage({type: "iterate:open", href: target()}, app));
  frame.src = initial;
  document.body.append(frame);
}
</script>
<noscript>Enable JavaScript to open Iterate.</noscript></body></html>`;
  return new Response(head ? null : html, { headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "content-security-policy": [
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      `frame-src ${origin} ${issuer}/oauth2/auth`,
      `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src ${origin}; connect-src ${origin}`,
    ].join("; "),
    "referrer-policy": "strict-origin",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
  } });
}
