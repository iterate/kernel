import * as v from "valibot";
import { Hostname } from "./mind-config.ts";

export const sandboxVariablesOf = (address: string, sandboxPath: string) => ({
  ITERATE_MIND: address,
  ITERATE_SANDBOX: sandboxPath,
});

export function ownSandboxOf(
  env: Record<string, string | undefined>,
  address: string,
): string | null {
  const sandbox = env.ITERATE_SANDBOX?.trim();
  if (!sandbox || env.ITERATE_MIND_TOKEN?.trim()) return null;
  return env.ITERATE_MIND?.trim().toLowerCase() === address ? sandbox : null;
}

export const SANDBOX_SESSION_REFUSED_HEADER = "x-iterate-sandbox-session-refused";

export const SANDBOX_REQUEST_REFUSED_HEADER = "x-iterate-sandbox-request-refused";

export function sandboxSessionRefusal(input: {
  sandbox: string;
  address: string;
  status: number | undefined;
  why: string | string[] | undefined;
}): string {
  const why = Array.isArray(input.why) ? input.why[0] : input.why;
  const way = `To act as a member instead, set ITERATE_MIND_TOKEN.`;
  return why
    ? `The sandbox ${input.sandbox} gets no session of its own with ${input.address}: ${why}. Its owner removes that rule to give it one. ${way}`
    : `${input.address} answered ${input.status} and served no session for the sandbox ${input.sandbox}: its stack may be older than this CLI, or this is no sandbox of that mind. ${way}`;
}

export function mindAddressOf(input: string): { address: string } | { error: string } {
  const typed = input.trim().toLowerCase();
  if (!typed) return { error: "Enter the mind's address, like iterate.example.com." };
  let hostname: string;
  try {
    hostname = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(typed) ? typed : `https://${typed}`).hostname;
  } catch {
    return { error: "Enter the mind's address, like iterate.example.com." };
  }
  hostname = hostname.replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return { address: hostname };
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("["))
    return { error: "A mind's address is a hostname, not an IP address." };
  if (!hostname.includes("."))
    return { error: "Enter the mind's whole address, like iterate.example.com." };
  const bare = /^[a-z0-9-]+\.[a-z0-9-]+\.?$/.test(typed);
  const address = mindAddressGiven(bare ? `iterate.${hostname}` : hostname);
  if (!address)
    return { error: "That is no hostname. Enter the mind's address, like iterate.example.com." };
  return { address };
}

export const mindAddressAsTyped = (address: string) =>
  /^[a-z0-9-]+\.[a-z0-9-]+$/.test(address) ? `https://${address}` : address;

export function mindAddressGiven(given: string): string | null {
  const address = given.toLowerCase();
  if (address === "localhost" || address.endsWith(".localhost")) return address;
  return v.is(Hostname, address) ? address : null;
}

export const mindApiUrlOf = (controlPlaneHostname: string) => `https://${controlPlaneHostname}/api`;

export const mindMcpUrlOf = (controlPlaneHostname: string) => `https://${controlPlaneHostname}/mcp`;

export const mindMcpNameOf = (controlPlaneHostname: string) =>
  controlPlaneHostname.replace(/[^a-zA-Z0-9_-]/g, "-");

export const mindProvideConnectResourceOf = (controlPlaneHostname: string) =>
  `${mindApiUrlOf(controlPlaneHostname)}/provide-connect`;

export const MIND_PROVIDE_EXTERNAL_MIND_HEADER = "x-iterate-provide-external-mind";

export const MIND_EGRESS_GATEWAY_PATH = "/api/egress-gateway";

export const EGRESS_GATEWAY_KEY_NAME = "egressGateway";

export function protectedResourceMetadataUrlOf(resource: string) {
  const { origin, pathname } = new URL(resource);
  return `${origin}/.well-known/oauth-protected-resource${pathname === "/" ? "" : pathname}`;
}

export const PAGE_REPORTER_SCRIPT_PATH = "/.page.js";
export const PAGE_REPORTER_EVENTS_PATH = "/.page-events";

export type ControlPlaneRoute = "auth" | "secrets" | "api" | "mcp" | "page-events";

export function controlPlaneRouteOf(url: URL): ControlPlaneRoute {
  if (url.pathname === PAGE_REPORTER_SCRIPT_PATH || url.pathname === PAGE_REPORTER_EVENTS_PATH)
    return "page-events";
  const under = (prefix: string) =>
    url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
  for (const route of ["api", "mcp"] as const)
    if (
      under(`/${route}`) ||
      url.pathname === new URL(protectedResourceMetadataUrlOf(`${url.origin}/${route}`)).pathname
    )
      return route;
  return under("/secrets") ? "secrets" : "auth";
}

export type MindResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
};
