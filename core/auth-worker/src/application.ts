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

export function applicationPath(path: string) {
  return path === "/" || path.startsWith("/~/");
}

// One frame for the life of the tab. The child owns history, so a navigation
// creates only one entry. Mirror the current address on the parent, including
// after Back. A child can only name app paths, never an account or API route.
export function applicationPage(origin: string, issuer: string, signedIn: boolean, head: boolean) {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>Iterate</title>
<link rel="preconnect" href="${origin}">
<link rel="icon" href="${origin}/icon.svg">
<style nonce="${nonce}">html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}body{overflow:hidden}
aside{position:fixed;bottom:max(12px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);padding:8px 12px;width:max-content;max-width:90%;box-sizing:border-box;background:white;color:#18181b;border:1px solid #ddd;border-radius:14px;font:14px system-ui;box-shadow:0 2px 12px #0001}
button{font:inherit;font-weight:600;background:none;color:inherit;border:0;padding:10px;cursor:pointer}
</style>
</head><body>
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
  const url = new URL(app);
  url.pathname = location.pathname.slice(2) || "/";
  url.search = location.search;
  url.hash = location.hash;
  return url;
}
const initial = target();
const ticket = initial.searchParams.has("ticket") || new URLSearchParams(initial.hash.slice(1)).has("ticket");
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
  const timer = initial.searchParams.has("bare") ? null : setTimeout(() => { help.hidden = false; }, 12000);
  function connected() {
    if (timer !== null) clearTimeout(timer);
    help.hidden = true;
  }
  document.getElementById("retry").onclick = () => location.reload();
  document.getElementById("login").onclick = signIn;
  addEventListener("message", event => {
    if (event.origin !== app || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type === "iterate:ready") {
      if (ticket) connected(); // The guest may take their time entering a name.
      return frame.contentWindow.postMessage({type: "iterate:attached"}, app);
    }
    if (message?.type === "iterate:sign-in") return signIn();
    if (message?.type !== "iterate:location" || typeof message.href !== "string" || !URL.canParse(message.href)) return;
    const url = new URL(message.href);
    if (url.origin !== app || url.username || url.password || url.searchParams.has("code")) return;
    connected();
    const path = url.pathname === "/" ? "/" : "/~" + url.pathname;
    const next = path + url.search + url.hash;
    if (next !== location.pathname + location.search + location.hash) history.replaceState(null, "", next);
  });
  addEventListener("hashchange", () => frame.contentWindow.postMessage({type: "iterate:open", href: target().href}, app));
  frame.src = initial.href;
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
