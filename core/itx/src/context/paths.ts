import { codedError, resolveContextPath } from "iterate/lib";

export function ancestorPathsOf(path: string): string[] {
  const segments = resolveContextPath("/", path).split("/").filter(Boolean);
  return segments.map((_, index) => `/${segments.slice(0, index).join("/")}`);
}

export type DurableObjectAddress = { path: string; name: string };

// Only inventoried physical names survive. Bind lazily because the Worker
// environment is unavailable when its module defines the host.
let legacy = (_name: string) => false;
export function bindGadgetStorage(
  host: Pick<import("../host.ts").ItxHost, "mindId" | "gadgetStorage">,
) {
  let names: Set<string> | undefined;
  legacy = (name) => {
    if (!names) {
      const inventory = host.gadgetStorage;
      if (inventory?.mindId !== host.mindId)
        throw codedError("INVALID_CONTEXT", "Missing or mismatched gadget storage inventory");
      names = new Set(inventory?.paths);
    }
    return names.has(name);
  };
}

const storage = "/devices";
const live = "/gadgets/live";
const within = (root: string, path: string) => path === root || path.startsWith(root + "/");

export function storedContextPath(path: string): string {
  if (!within(storage, path)) return path;
  if (!legacy(path)) throw codedError("INVALID_CONTEXT", "Unlisted gadget storage name");
  return live + path.slice(storage.length);
}

function address(path: string): DurableObjectAddress {
  const canonical = resolveContextPath("/", path);
  if (within(storage, canonical))
    throw codedError("INVALID_CONTEXT", "Lent gadgets live under /gadgets/live");
  if (within(live, canonical)) {
    const name = storage + canonical.slice(live.length);
    if (legacy(name)) return { path: canonical, name };
  }
  return { path: canonical, name: canonical };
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
