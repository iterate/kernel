import { codedError, resolveContextPath } from "iterate/lib";

export function ancestorPathsOf(path: string): string[] {
  const segments = resolveContextPath("/", path).split("/").filter(Boolean);
  return segments.map((_, index) => `/${segments.slice(0, index).join("/")}`);
}

export type DurableObjectAddress = { path: string; name: string };

// Preserve the storage identity of the entire lender subtree. Only physical
// names and persisted context locations may enter through the old spelling.
const storage = "/devices";
const live = "/gadgets/live";
const within = (root: string, path: string) => path === root || path.startsWith(root + "/");

export function storedContextPath(path: string): string {
  return within(storage, path) ? live + path.slice(storage.length) : path;
}

function address(path: string): DurableObjectAddress {
  const canonical = resolveContextPath("/", path);
  if (within(storage, canonical))
    throw codedError("INVALID_CONTEXT", "Lent gadgets live under /gadgets/live");
  const name = within(live, canonical) ? storage + canonical.slice(live.length) : canonical;
  return { path: canonical, name };
}

export const DurableObjectNameCodec = {
  address,
  stringify(path: string): string {
    return address(path).name;
  },
  parse(name: string): DurableObjectAddress {
    const decoded = address(storedContextPath(name));
    if (decoded.name !== name)
      throw codedError("INVALID_CONTEXT", `invalid context name ${JSON.stringify(name)}`);
    return decoded;
  },
};
