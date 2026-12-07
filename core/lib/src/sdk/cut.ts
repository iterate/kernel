export function pathOf(path: unknown): string {
  const isId = (s: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ||
    /^[0-9a-f]{32,}$/i.test(s) ||
    (s.length >= 12 && /^\w+$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)) ||
    (s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && (s.length >= 20 || /\d/.test(s)));
  return String(path ?? "")
    .split(/[?#]/)[0]!
    .slice(0, 2_000)
    .split("/")
    .map((s) => (isId(s) ? "<id>" : s))
    .join("/")
    .slice(0, 200);
}

export function cut(text: unknown): string {
  const keep = (path: string, rest?: string) => {
    const [, folder, file, at] =
      /^(.*?\/)?([\w.-]{1,80}\.(?:m?[jt]sx?|css|wasm))?((?::\d+){0,2})$/.exec(path || "/") ?? [];
    const line = at || (rest || "").match(/(?::\d+){1,2}$/)?.[0] || "";
    return file ? pathOf(folder || "") + file + line : pathOf(path || "/") + line;
  };
  return String(text ?? "")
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
