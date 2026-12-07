import fs from "node:fs";
import path from "node:path";

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"]);
const SKIP_DIR = new Set(["node_modules", "dist", "build", "generated", ".git", "vendor", "test", "tests", "__tests__", "test-support", "e2e"]);
const WORDS = ["agent-ui", "llmRequestPolicy", "widget", "mcp"].map((w) => [w, new RegExp(`\\b${w}\\b`, "i")]);
const STDLIB_IMP = /\b(?:from|import|require)\b[^;\n]*["'][^"']*stdlib[^"']*["']/i;
const MCP_ALLOW = new Set(
  `core/alchemy/src/retired-cloudflare-oauth-client.ts core/auth-worker/src/access-list.ts core/auth-worker/src/authorize.ts core/auth-worker/src/device/page.ts core/auth-worker/src/device/start.ts
   core/auth-worker/src/self-test.ts core/auth-worker/src/sessions-page.ts core/boundary-worker/src/stamp.ts core/itx/src/caller.ts core/itx/src/context/built-ins.ts
   core/itx/src/context/context-activity-stack.ts core/itx/src/serve-host.ts core/lib/src/api.ts core/lib/src/mind-api.ts core/lib/src/sdk/auth.ts core/lib/src/sdk/index.ts
   core/lib/src/sdk/loaded-worker.ts core/lib/src/sdk/mcp.ts core/lib/src/signed.ts core/mind-worker/src/http.ts core/mind-worker/src/integrations/mcp.ts core/mind-worker/src/library.ts
   core/mind-worker/src/library/mcp.ts core/mind-worker/src/mcp-skills.ts core/mind-worker/src/mcp.ts core/secrets-worker/src/secret/durable-object.ts`.trim().split(/\s+/),
);
const RP = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", ";", "{", "}", "\n", "~", "^", "+", "-", "*", "%", "<", ">", "return", "case", "throw", "in", "of", "typeof"]);
const strip = (s) => {
  let out = "", p = "";
  for (let i = 0, n = s.length; i < n; ) {
    const c = s[i];
    if (c === "'" || c === '"' || c === "`") { for (out += c, i++; i < n; ) { const k = s[i]; if (c !== "`" && k === "\n") break; out += k; if (k === "\\" && i + 1 < n) { out += s[i + 1]; i += 2; continue; } i++; if (k === c) break; } p = c; }
    else if (c === "/" && s[i + 1] === "/") { while (i < n && s[i] !== "\n") i++; }
    else if (c === "/" && s[i + 1] === "*") { for (i += 2; i < n && !(s[i] === "*" && s[i + 1] === "/"); i++) if (s[i] === "\n") out += "\n"; i += 2; }
    else if (c === "/" && RP.has(p)) { let j = i + 1, cls = false, ok = false; for (; j < n && s[j] !== "\n"; j++) { if (s[j] === "\\") j++; else if (s[j] === "[") cls = true; else if (s[j] === "]") cls = false; else if (s[j] === "/" && !cls) { ok = true; j++; break; } } if (ok) { out += s.slice(i, j); i = j; p = "/"; } else { out += c; i++; p = c; } }
    else if (/[A-Za-z0-9_$]/.test(c)) { let j = i; while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++; out += (p = s.slice(i, j)); i = j; }
    else { out += c; if (c !== " " && c !== "\t" && c !== "\r") p = c; i++; }
  }
  return out;
};
const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, ".."));
const walk = (d, out = []) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { if (SKIP_DIR.has(e.name)) continue; const r = path.posix.join(d, e.name); if (e.isDirectory()) walk(r, out); else if (CODE_EXT.has(path.extname(e.name)) && !/\.(test|spec|d)\./.test(e.name)) out.push(r); } return out; };
const hits = [];
for (const rel of walk("core")) strip(fs.readFileSync(path.join(root, rel), "utf8")).split("\n").forEach((raw, i) => { const line = raw.replace(/https?:\/\/[^/\s"'`<>)]+/gi, ""); for (const [w, re] of WORDS) if (!(w === "mcp" && MCP_ALLOW.has(rel)) && re.test(line)) hits.push(`${rel}:${i + 1} ${w}`); if (STDLIB_IMP.test(raw)) hits.push(`${rel}:${i + 1} stdlib-import`); });
for (const h of hits) console.log(h);
if (hits.length) process.exitCode = 1;
