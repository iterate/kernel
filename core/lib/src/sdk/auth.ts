import { isSameOriginBrowserRequest } from "../lib.ts";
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
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_FACET_HEADER,
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_META_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
} from "../mind-ingress.ts";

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
  /** Hand an inbound edge WebSocket upgrade directly to a facet's `fetch(request)` (which calls
   *  `caps.acceptWebSocket` and must opt in with `static acceptsEdgeSockets = true`).
   *  Requires a verified person + same-origin check by default; pass `{ public: true }` only for
   *  app-authenticated server-to-server WebSocket callbacks (e.g. Twilio / Cloudflare SFU), which
   *  still refuse cross-site browser requests carrying `Origin` or `Sec-Fetch-Site`. */
  facetSocket(
    request: Request,
    target: { path: string; facet: string; meta?: unknown; public?: true },
  ): Response {
    if (!target.public) {
      const denied = auth.requirePerson(request);
      if (denied) return denied;
    } else if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) {
      const refused = crossSiteRefusal(request);
      if (refused) return refused;
    }
    const token = request.headers.get(ITERATE_SERVE_TOKEN_HEADER);
    if (!token) {
      return new Response("facetSocket: only valid on a WebSocket upgrade.\n", {
        status: 426,
        headers: { upgrade: "websocket" },
      });
    }
    const meta = target.meta === undefined ? undefined : JSON.stringify(target.meta);
    return new Response("Open this path as a WebSocket.\n", {
      status: 426,
      headers: {
        upgrade: "websocket",
        [ITERATE_SERVE_HEADER]: "facet-socket",
        [ITERATE_SERVE_TOKEN_HEADER]: token,
        [ITERATE_SERVE_CONTEXT_HEADER]: target.path,
        [ITERATE_SERVE_FACET_HEADER]: target.facet,
        ...(meta !== undefined && { [ITERATE_SERVE_META_HEADER]: meta }),
      },
    });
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
