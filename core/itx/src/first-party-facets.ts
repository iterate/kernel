import { codedError } from "iterate/lib";
import { itxHost } from "./host.ts";

function firstPartyFacet(name: string) {
  const facets = itxHost().firstPartyFacets;
  return Object.hasOwn(facets, name) ? facets[name] : undefined;
}

export function firstPartyFacetClassOf(name: string): string | undefined {
  return firstPartyFacet(name)?.className;
}

export function firstPartyFacetNames(): string[] {
  return Object.keys(itxHost().firstPartyFacets);
}

export function firstPartyRowConsumesOf(name: string): string[] | undefined {
  const consumes = firstPartyFacet(name)?.consumes;
  return consumes ? [...consumes, "events.iterate.com/itx/woken"] : undefined;
}

export function retiredFacet(path: string, name: string) {
  return name === "device" && path !== "/gadgets/live" && /^\/gadgets\/(?:live\/)?[A-Za-z0-9_][\w.-]*$/.test(path);
}

export function assertFacetPlacement(name: string, path: string): void {
  if (retiredFacet(path, name))
    throw codedError("NO_FACET", "The old gadget processor was retired");
  const placement = firstPartyFacet(name)?.placement;
  if (!placement || placement.mayBeHostedOn(path)) return;
  throw codedError(
    "FORBIDDEN",
    `facet "${name}" is first-party and is hosted only on ${placement.where} — never on ${path}`,
  );
}
