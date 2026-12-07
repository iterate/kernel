// Intentionally no `_` italics so names like OPENAI_API_KEY stay intact; all text is HTML-escaped.
import { escaped } from "./callback-page.ts";

const INLINE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s()]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;

function inline(text: string): string {
  let html = "";
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    html += escaped(text.slice(at, match.index));
    at = match.index + match[0].length;
    const [, code, label, href, bold, italic] = match;
    if (code) html += `<code>${escaped(code)}</code>`;
    else if (label && href) html += link(label, href);
    else if (bold) html += `<strong>${escaped(bold)}</strong>`;
    else html += `<em>${escaped(italic || "")}</em>`;
  }
  return html + escaped(text.slice(at));
}

function link(label: string, href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return escaped(`[${label}](${href})`);
  }
  if (url.username || url.password) return escaped(`[${label}](${href})`);
  const own = sameAddress(label, url);
  return `<a href="${escaped(url.href)}" target="_blank" rel="noopener noreferrer">${escaped(label)}</a>${own ? "" : ` <span class="muted">(${escaped(url.host)})</span>`}`;
}

function sameAddress(label: string, url: URL): boolean {
  try {
    const read = new URL(/^https:\/\//i.test(label) ? label : `https://${label}`);
    return !read.username && !read.password && read.href === url.href;
  } catch {
    return false;
  }
}

const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export const markdownHtml = (markdown: string): string =>
  markdown
    .replace(BIDI_CONTROLS, "")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${paragraph.split("\n").map(inline).join("<br>")}</p>`)
    .join("");
