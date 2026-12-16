import { codedError, resolveContextPath } from "iterate/lib";

export function ancestorPathsOf(path: string): string[] {
  const segments = resolveContextPath("/", path).split("/").filter(Boolean);
  return segments.map((_, index) => `/${segments.slice(0, index).join("/")}`);
}

export type DurableObjectAddress = { path: string; name: string };

export const DurableObjectNameCodec = {
  stringify(path: string): string {
    return DurableObjectNameCodec.address(path).name;
  },
  address(path: string): DurableObjectAddress {
    const canonical = resolveContextPath("/", path);
    if (canonical === "/devices" || canonical.startsWith("/devices/"))
      throw codedError("INVALID_CONTEXT", "Retired context path");
    return { path: canonical, name: canonical };
  },
  parse(name: string): DurableObjectAddress {
    const address = DurableObjectNameCodec.address(name);
    if (address.name !== name)
      throw codedError(
        "INVALID_CONTEXT",
        `invalid context name ${JSON.stringify(name)}: a context's name is its canonical path, ${JSON.stringify(address.name)}`,
      );
    return address;
  },
};
