import { plainPageCss } from "./theme/plain-page-css.ts";

export { plainPageCss };

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Base64(text: string): string {
  const src = new TextEncoder().encode(text);
  const bitLen = src.length * 8;
  const padLen = ((src.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(src);
  buf[src.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padLen - 4, bitLen >>> 0);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const r = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = r(w[i - 15]!, 7) ^ r(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = r(w[i - 2]!, 17) ^ r(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i]! + w[i]!) >>> 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => ov.setUint32(i * 4, v));
  let bin = "";
  for (const byte of out) bin += String.fromCharCode(byte);
  return btoa(bin);
}

export const plainPageCssHash = `'sha256-${sha256Base64(plainPageCss)}'`;

const GLYPH = `<g transform="translate(20 20) scale(0.92)"><path d="M264.649 170.149H289.821L286.092 186.904L276.303 233.444L270.709 259.971L263.717 293.015L258.124 320.008L251.131 352.586L249.267 364.687V371.668L249.733 372.133H253.462L259.522 369.806L266.048 365.617L275.371 357.24L282.829 349.328L286.558 345.14L288.888 346.071L294.948 350.725L308 360.498L307.068 362.36L303.339 367.944L296.813 376.322L291.685 382.837L286.558 388.422L282.363 393.076L275.837 399.592L272.108 402.849L267.446 406.573L262.785 409.83L256.725 413.554L247.869 417.742L238.08 420.535L231.554 421H224.096L216.637 420.069L211.51 418.673L206.382 416.811L201.255 413.088L196.594 408.434L192.865 400.988L191.466 394.938L191 389.818V383.768L193.797 365.152L199.857 335.832L207.315 301.392L224.096 223.205L225.028 216.224V206.916L224.562 205.054L222.231 204.123L219.434 203.193L206.382 203.658L196.127 204.589H193.331V178.526L194.263 175.734L258.59 170.615L264.649 170.149Z"/><path d="M264.649 78H268.844L275.836 78.9308L282.362 80.7924L287.49 83.5848L292.151 87.7734L295.414 92.8928L297.278 96.616L299.143 105.924L299.609 113.836L299.143 118.49L298.677 122.213L296.812 128.729L293.549 134.779L290.286 138.502L286.091 141.76L282.362 143.621L278.167 145.018L274.438 145.948L267.912 146.414H260.92L254.394 145.483L249.267 144.087L244.139 141.294L239.944 138.037L236.681 133.383L233.884 127.332L232.486 121.282L232.02 117.559V108.716L232.952 101.735L234.816 95.6852L237.613 90.1004L240.41 86.3772L246.936 82.1886L252.529 79.8616L259.522 78.4654L264.649 78Z"/></g>`;

const MARK = `<div class="mark" aria-hidden="true"><svg viewBox="0 0 500 500" xmlns="http://www.w3.org/2000/svg"><rect width="500" height="500"/>${GLYPH}</svg></div>`;

export const PLAIN_PAGE_ICON_SRC = "data:";
const ICON = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(
  `<svg viewBox="0 0 500 500" xmlns="http://www.w3.org/2000/svg"><rect width="500" height="500" rx="112" fill="#000"/>${GLYPH.replace("<g ", '<g fill="#fff" ')}</svg>`,
)}">`;

const escapedText = (text: string) =>
  text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

export type Fact = { label: string; value: string; note?: string; help?: string };

const helpMark = (about: string, help: string) =>
  `<details class="help"><summary aria-label="About ${escapedText(about)}">?</summary><p>${escapedText(help)}</p></details>`;

export function factsTable(rows: Fact[]): string {
  const row = ({ label, value, note, help }: Fact) =>
    `<div><dt>${escapedText(label)}${help ? ` ${helpMark(label, help)}` : ""}</dt><dd>${value}${
      note ? `<span class="note">${note}</span>` : ""
    }</dd></div>`;
  return `<dl class="facts">${rows.map(row).join("")}</dl>`;
}

const KEEP_PAGE_ERRORS =
  `(function(w){if(w.__pageEvents)return;var q=w.__pageEvents={early:[]};q.keep=function(e){q.early.length<20&&q.early.push(e)};` +
  `w.addEventListener("error",q.keep,true);w.addEventListener("unhandledrejection",q.keep)})(window)`;

export function pageReporterHead(nonce?: string): string {
  const attr = nonce ? ` nonce="${nonce}"` : "";
  return `<script${attr}>${KEEP_PAGE_ERRORS}</script><script${attr} async fetchpriority="low" src="/.page.js"></script>`;
}

export function standalonePage(input: {
  title: string;
  head: string;
  body: string;
  wide?: boolean;
  asker?: string;
  mark?: string;
  centered?: boolean;
  mind?: string;
  mindMark?: string;
  reporter?: boolean | string;
}) {
  const own = input.mindMark || MARK;
  const head = input.asker
    ? `<div class="asks">${own}<span class="joins" aria-hidden="true"></span>${input.asker}</div>`
    : input.mind
      ? `<div class="masthead">${own}<span class="mind">${escapedText(input.mind)}</span></div>`
      : input.mark || own;
  const card = input.wide
    ? ' class="wide"'
    : input.asker || input.centered
      ? ' class="centered"'
      : "";
  const reporter = input.reporter
    ? pageReporterHead(typeof input.reporter === "string" ? input.reporter : undefined)
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${reporter}<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapedText(input.title)}</title>${ICON}<style>${plainPageCss}</style>${input.head}</head><body><main${card}>${head}${input.body}</main></body></html>`;
}
