export const PATH_RULE = `function pathOf(path) {
  const isId = (s) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
    /^[0-9a-f]{32,}$/i.test(s) ||
    (s.length >= 12 && /^\\w+$/.test(s) && /[A-Za-z]/.test(s) && /\\d/.test(s)) ||
    (s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && (s.length >= 20 || /\\d/.test(s)));
  return String(path).split(/[?#]/)[0].slice(0, 2000).split("/").map((s) => (isId(s) ? "<id>" : s)).join("/").slice(0, 200);
}`;

export function pathOf(path: string | undefined): string {
  const isId = (s: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
    /^[0-9a-f]{32,}$/i.test(s) ||
    (s.length >= 12 && /^\w+$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)) ||
    (s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && (s.length >= 20 || /\d/.test(s)));
  return (path || "")
    .split(/[?#]/)[0]!
    .slice(0, 2_000)
    .split("/")
    .map((s) => (isId(s) ? "<id>" : s))
    .join("/")
    .slice(0, 200);
}

export const CUT_RULE = `function cut(text) {
  const keep = (path, rest) => {
    const [, folder, file, at] = /^(.*?\\/)?([\\w.-]{1,80}\\.(?:m?[jt]sx?|css|wasm))?((?::\\d+){0,2})$/.exec(path || "/") || [];
    const line = at || ((rest || "").match(/(?::\\d+){1,2}$/) || [""])[0];
    return file ? pathOf(folder || "") + file + line : pathOf(path || "/") + line;
  };
  return String(text == null ? "" : text)
    .replace(/[a-z][a-z0-9+.-]*:\\/\\/[^\\s"'()<>\\/?#]*([^\\s"'()<>?#]*)([?#][^\\s"'()<>]*)?/gi, (_, path, rest) => keep(path, rest))
    .replace(/(^|[\\s"'(=@])\\/\\/[^\\s"'()<>\\/?#]*([^\\s"'()<>?#]*)([?#][^\\s"'()<>]*)?/g, (_, before, path, rest) => before + keep(path, rest))
    .replace(/(^|[\\s"'(=@])((?:\\.{0,2}\\/)[^\\s"'()<>?#]*)([?#][^\\s"'()<>]*)?/g, (_, before, path, rest) => before + keep(path, rest))
    .replace(/([^\\s"'()<>?#]+)([?#][^\\s"'()<>]+)/g, (_, path, rest) => keep(path, rest))
    .replace(/\\b[a-z_]*(?:code|state|token)=[^\\s&"'(),;<>]*|\\bbearer\\s+[^\\s"'(),;<>]+/gi, "<cut>")
    .replace(/[A-Za-z0-9_+=-]{32,}/g, "<cut>");
}`;

export function cut(text: string | undefined): string {
  const keep = (path: string, rest?: string) => {
    const [, folder, file, at] =
      /^(.*?\/)?([\w.-]{1,80}\.(?:m?[jt]sx?|css|wasm))?((?::\d+){0,2})$/.exec(path || "/") ?? [];
    const line = at || (rest || "").match(/(?::\d+){1,2}$/)?.[0] || "";
    return file ? pathOf(folder || "") + file + line : pathOf(path || "/") + line;
  };
  return (text || "")
    .replace(
      /[a-z][a-z0-9+.-]*:\/\/[^\s"'()<>/?#]*([^\s"'()<>?#]*)([?#][^\s"'()<>]*)?/gi,
      (_, path: string, rest?: string) => keep(path, rest),
    )
    .replace(
      /(^|[\s"'(=@])\/\/[^\s"'()<>/?#]*([^\s"'()<>?#]*)([?#][^\s"'()<>]*)?/g,
      (_, before: string, path: string, rest?: string) => before + keep(path, rest),
    )
    .replace(
      /(^|[\s"'(=@])((?:\.{0,2}\/)[^\s"'()<>?#]*)([?#][^\s"'()<>]*)?/g,
      (_, before: string, path: string, rest?: string) => before + keep(path, rest),
    )
    .replace(/([^\s"'()<>?#]+)([?#][^\s"'()<>]+)/g, (_, path: string, rest: string) =>
      keep(path, rest),
    )
    .replace(/\b[a-z_]*(?:code|state|token)=[^\s&"'(),;<>]*|\bbearer\s+[^\s"'(),;<>]+/gi, "<cut>")
    .replace(/[A-Za-z0-9_+=-]{32,}/g, "<cut>");
}

export const PAGE_EVENTS_PATH = "/.page-events";
const MOST_SENDS = 10;

export const PAGE_TAG_SCRIPT = `(() => {
  if (window.__pageTag) return;
  window.__pageTag = true;
  ${PATH_RULE}
  ${CUT_RULE}
  const page = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const pathname = cut(pathOf(location.pathname));
  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      return "";
    }
  })();
  const opened = performance.now();
  let shownAt = document.visibilityState === "visible" ? opened : null;
  let seenMs = 0;
  let furthest = scrollY, lcp = 0, inp = 0, cls = 0;
  const watch = (type, fn, extra) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...extra }); } catch {} };
  watch("largest-contentful-paint", (e) => { if (e.startTime > lcp) lcp = Math.round(e.startTime); });
  watch("layout-shift", (e) => { if (!e.hadRecentInput) cls += e.value || 0; });
  watch("event", (e) => { if (e.interactionId && e.duration > inp) inp = Math.round(e.duration); }, { durationThreshold: 16 });
  const loadOf = () => { const out = { cls: Math.round(cls * 1000) / 1000 }; try { const nav = performance.getEntriesByType("navigation")[0], fcp = performance.getEntriesByType("paint").find((p) => p.name === "first-contentful-paint"); if (nav?.responseStart > 0) out.firstByte = Math.round(nav.responseStart); if (nav?.domContentLoadedEventEnd > 0) out.ready = Math.round(nav.domContentLoadedEventEnd); if (nav?.loadEventEnd > 0) out.loaded = Math.round(nav.loadEventEnd); if (fcp?.startTime > 0) out.fcp = Math.round(fcp.startTime); } catch {} if (lcp > 0) out.largestPaint = lcp; if (inp > 0) out.inp = inp; return out; };
  let sends = 0;
  let n = 0;
  const errors = new Set();
  const send = (events) => {
    if (sends >= ${MOST_SENDS}) return;
    sends += 1;
    try {
      fetch("${PAGE_EVENTS_PATH}", {
        method: "POST",
        keepalive: true,
        referrerPolicy: "no-referrer",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
        page: {
          id: page,
          title: String(document.title || "").slice(0, 120),
          screen: [screen.width, screen.height],
          viewport: [innerWidth, innerHeight],
          language: navigator.language || "",
          timezone,
          timezoneOffset: new Date().getTimezoneOffset(),
        },
        events,
      }),
      }).catch(() => {});
    } catch {}
  };
  const record = (event) => ({ ...event, n: (n += 1), pathname, at: new Date().toISOString() });
  // how far down the page was seen, as a whole percent, worked out once as the page goes away
  const scrolledOf = () => {
    try {
      const height = document.documentElement.scrollHeight;
      return height <= innerHeight ? 100 : Math.round(Math.min((Math.max(furthest, scrollY) + innerHeight) / height, 1) * 100);
    } catch {
      return 0;
    }
  };
  const errorSeen = (kind, error, said) => {
    try {
      const message = cut(String(said || (error && error.message) || error || "").slice(0, 2000)).slice(0, 300);
      if (errors.has(message)) return;
      errors.add(message);
      const stack = cut(String((error && error.stack) || "").slice(0, 8000)).slice(0, 1000);
      send([record({ type: "error", kind, message, stack })]);
    } catch {}
  };
  addEventListener("error", (event) => errorSeen("uncaught", event.error, event.message));
  addEventListener("unhandledrejection", (event) => errorSeen("rejection", event.reason));
  // one comparison a scroll, and no layout read
  addEventListener("scroll", () => void (scrollY > furthest && (furthest = scrollY)), { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") shownAt = performance.now();
    else if (shownAt !== null) (seenMs += performance.now() - shownAt), (shownAt = null);
  });
  let left = false;
  addEventListener("pagehide", () => {
    if (left) return;
    left = true;
    const scrolled = scrolledOf();
    const now = performance.now();
    const seen = seenMs + (shownAt === null ? 0 : now - shownAt);
    send([record({ type: "left", openMs: Math.round(now - opened), seenMs: Math.round(seen), scrolled, load: loadOf() })]);
  });
  send([record({ type: "viewed" })]);
})();`;
