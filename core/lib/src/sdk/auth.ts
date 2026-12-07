import { isSameOriginBrowserRequest } from "../lib.ts";
import { isMindControlPlaneHostname } from "../signed.ts";
import {
  type AddressedPerson,
  type Guest,
  type MindPerson,
  type Person,
  type Principal,
  principalStampOf,
  stampedPersonOf,
} from "../principal.ts";
import {
  ITERATE_CONTROL_PLANE_HOSTNAME_HEADER,
  ITERATE_MIND_ZONE_HEADER,
  ITERATE_SERVE_ADMITS_HEADER,
  ITERATE_SERVE_THREADS_HEADER,
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
} from "../mind-ingress.ts";

function asks(request: Request, serve: string): Record<string, string> {
  const token = request.headers.get(ITERATE_SERVE_TOKEN_HEADER);
  return { [ITERATE_SERVE_HEADER]: serve, ...(token && { [ITERATE_SERVE_TOKEN_HEADER]: token }) };
}

export const auth = {
  require(request: Request): Response | null {
    const refused = crossSiteRefusal(request);
    if (refused) return refused;
    if (principalStampOf(request.headers).principal) return null;
    return signIn('Bearer realm="iterate"');
  },
  principal(request: Request): Principal | null {
    const { principal, mind } = principalStampOf(request.headers);
    return principal || mind || null;
  },
  requirePerson(request: Request, options: PersonOptions = {}): Response | null {
    const refused = crossSiteRefusal(request);
    if (refused) return refused;
    const person = stampedPersonOf(request);
    if (person && taken(person, options)) return null;
    if (person) return wayRefusal(person.method);
    return signIn('Bearer realm="iterate", scope="identity"');
  },
  person: personOf,
  mindSignIn(request: Request, hostname: string): Response {
    const mind = hostname.trim().toLowerCase();
    if (!isMindControlPlaneHostname(mind))
      return new Response("That is no mind's address.\n", {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
    const next = new URL(request.url);
    next.searchParams.delete("mind");
    const to = new URL(`https://${auth.controlPlaneHostname(request)}/sign-in/mind`);
    to.search = new URLSearchParams({ mind, next: next.href }).toString();
    return new Response(null, {
      status: 302,
      headers: { location: to.href, "Cache-Control": "no-store" },
    });
  },
  mcpRun(request: Request, message: McpRunMessage): Response {
    return auth.require(request) || Response.json(message, { headers: asks(request, "mcp-run") });
  },
  personItx(
    request: Request,
    path: string,
    options: PersonOptions & { admits?: string; threads?: true } = {},
  ): Response {
    return (
      auth.requirePerson(request, options) ||
      new Response("Open this path as a WebSocket: it is the page's view of one context.\n", {
        status: 426,
        headers: {
          upgrade: "websocket",
          ...asks(request, "person-itx"),
          [ITERATE_SERVE_CONTEXT_HEADER]: path,
          ...(options.admits && { [ITERATE_SERVE_ADMITS_HEADER]: options.admits }),
          ...(options.threads && { [ITERATE_SERVE_THREADS_HEADER]: "1" }),
        },
      })
    );
  },
  controlPlaneHostname(request: Request): string {
    const controlPlaneHostname = request.headers.get(ITERATE_CONTROL_PLANE_HOSTNAME_HEADER);
    if (!controlPlaneHostname)
      throw new Error(
        `This request has no ${ITERATE_CONTROL_PLANE_HOSTNAME_HEADER}: the platform did not hand it to this code.`,
      );
    return controlPlaneHostname;
  },
  mindZone(request: Request): string {
    const zone = request.headers.get(ITERATE_MIND_ZONE_HEADER);
    if (!zone)
      throw new Error(
        `This request has no ${ITERATE_MIND_ZONE_HEADER}: the platform did not hand it to this code.`,
      );
    return zone;
  },
  memberPage(request: Request): Response | null {
    const url = new URL(request.url);
    if (url.pathname === "/.auth/session.json") {
      const issuer = `https://${auth.controlPlaneHostname(request)}`;
      return Response.json({ issuer, defaultIssuer: issuer });
    }
    if (url.pathname === "/.auth/minds.json") {
      const mind = auth.controlPlaneHostname(request);
      return Response.json({ minds: [{ address: mind, lastUsedAt: Date.now() }], lastUsed: mind });
    }
    if (url.pathname === "/.auth/logout")
      return new Response(null, { status: 307, headers: { location: "/.iterate/sign-out" } });
    return null;
  },
};

export type McpRunMessage = {
  jsonrpc: "2.0";
  id: string | number;
  method: "tools/call";
  params: {
    name: "run";
    arguments: { script: string; turn?: string };
    _meta?: Record<string, unknown>;
  };
};

type PersonOptions = { guests?: boolean; minds?: boolean };

type PersonFor<O extends PersonOptions> =
  | AddressedPerson
  | (O extends { guests: true } ? Guest : never)
  | (O extends { minds: true } ? MindPerson : never);

const taken = (person: Person, options: PersonOptions) =>
  person.method === "guest"
    ? Boolean(options.guests)
    : person.method === "mind"
      ? Boolean(options.minds)
      : true;

function personOf<O extends PersonOptions = {}>(
  request: Request,
  options?: O,
): PersonFor<O> | null {
  const person = stampedPersonOf(request);
  return person && taken(person, options || {}) ? (person as PersonFor<O>) : null;
}

const wayRefusal = (method: Person["method"]) =>
  new Response(
    method === "mind"
      ? "This page takes no sign-in by another mind. Sign out, and sign in here.\n"
      : "This page takes no guests. Sign out, and sign in with your address.\n",
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );

function crossSiteRefusal(request: Request): Response | null {
  const isWebSocketUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const isRead = ["GET", "HEAD", "OPTIONS"].includes(request.method) && !isWebSocketUpgrade;
  if (isRead || isSameOriginBrowserRequest(request)) return null;
  return new Response("Cross-site request refused", { status: 403 });
}

function signIn(challenge: string): Response {
  return new Response("Sign in\n", {
    status: 401,
    headers: { "WWW-Authenticate": challenge, "Cache-Control": "no-store" },
  });
}
