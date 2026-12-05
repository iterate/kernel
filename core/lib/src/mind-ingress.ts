// mind-ingress.ts — THE HEADERS THAT A HOST OF THE MIND AND THE PLATFORM PASS EACH OTHER
// (`iterate/mind-ingress`). Every hostname of a mind's zones but its control-plane hostname reaches the
// config worker's `fetch`, which routes on `new URL(request.url).hostname` in plain code.

/** THE MIND'S CONTROL-PLANE HOSTNAME, on every request that the mind Worker hands to the mind's own
 *  code: where the mind's sign-in, its keys and its approvals pages are. The mind's code and its
 *  apps read it here (iterate/sdk `auth.controlPlaneHostname`) and never work it out from the hostname
 *  a request came in on, which may be in another zone. The mind Worker says it from its own
 *  config, as the kernel's host (core/mind-worker/src/itx-host.ts `loadedCodeRequestHeaders`), and
 *  the kernel sets it over whatever a request carried each time it hands one to loaded code: in
 *  every context, and whoever made the request. */
export const ITERATE_CONTROL_PLANE_HOSTNAME_HEADER = "x-iterate-control-plane-hostname";

/** THE MIND'S FIRST ZONE, beside its control-plane hostname and set the same way: the domain whose
 *  hosts serve the mind's apps (`esm.<zone>`, `tasks.<zone>`). The control-plane hostname may be
 *  the zone itself, so an app takes the zone from here (iterate/sdk `auth.mindZone`) and never
 *  cuts it from either hostname. */
export const ITERATE_MIND_ZONE_HEADER = "x-iterate-mind-zone";

/** WHAT A CONFIG WORKER'S ANSWER ASKS THE PLATFORM TO SERVE IN ITS PLACE, on a mind host:
 *  `itx` is the member's own itx over a WebSocket (iterate/sdk `auth.itx`), and `person-itx` a
 *  signed-in person's narrow view of one context (iterate/sdk `auth.personItx`), the context that
 *  `ITERATE_SERVE_CONTEXT_HEADER` names; and `mcp-run` one call of the MCP tool `run`, the
 *  JSON-RPC message that is the answer's body (iterate/sdk `auth.mcpRun`); and `mcp-server` a
 *  whole MCP server, whose class the answer's body names (iterate/sdk `auth.mcpServer`). An answer, never a call: the platform serves it for the
 *  caller the boundary stamped on the request it still holds, so the config worker names no
 *  caller. The platform drops both headers from every answer it does not honour, so they never
 *  reach a browser.
 *
 *  ONLY THE MIND'S OWN CODE CAN ASK. The platform acts on this header only beside
 *  `ITERATE_SERVE_TOKEN_HEADER` with the token of this one request. So an answer that the config
 *  worker got from somewhere else and returns as it is (a site it proxies) asks for nothing,
 *  whatever headers it holds. Ask through iterate/sdk `auth`, which echoes the token. */
export const ITERATE_SERVE_HEADER = "x-iterate-serve";

/** THE TOKEN OF ONE HANDOFF: random for each request, on the Request that the platform hands to
 *  the code its ingress names, and on no other. The kernel sets it from the call's own state,
 *  over whatever a Request carried, and takes it off every Request that code sends on: out of
 *  the stack, to a sandbox's port, or to other loaded code. An answer asks the platform to serve
 *  in its place (`ITERATE_SERVE_HEADER`) only when it holds the same token in this header. */
export const ITERATE_SERVE_TOKEN_HEADER = "x-iterate-serve-token";

/** WHO VISITS, AS THE PLATFORM SIGNED IT: on the Request that the platform hands to the code its
 *  ingress names, and on no other, beside the handoff token. It names the visitor of that one
 *  request (the member and their grant, the signed-in person, or another mind) under the mind's
 *  signing key, for a minute. The config hands it back to the platform alone, on the Request of
 *  `itx.workers.get(spec).fetchAsVisitor(request)`: the platform then tells the loaded worker who
 *  visits, as it told the config. No code reads it or writes one: the kernel takes it off every
 *  Request that code sends on, and trusts none that its key did not sign. */
export const ITERATE_VISITOR_HEADER = "x-iterate-visitor";

/** The context path a `person-itx` answer names: the one context the person's socket reaches. */
export const ITERATE_SERVE_CONTEXT_HEADER = "x-iterate-serve-context";

/** The facet of that context a `person-itx` answer names, if any: the platform asks its person
 *  method `admits()` whether a person who is no member still reaches the context (iterate/sdk
 *  `auth.personItx`, `admits`). */
export const ITERATE_SERVE_ADMITS_HEADER = "x-iterate-serve-admits";

/** "1" when a `person-itx` answer says that the person's socket also reaches the threads of that
 *  context, `<path>/t/<n>` (iterate/sdk `auth.personItx`, `threads`). */
export const ITERATE_SERVE_THREADS_HEADER = "x-iterate-serve-threads";

/** THE PAGE'S OWN ITX: the one path of a mind's host that the boundary sends on to the mind
 *  from under `/.iterate/`, and that the platform answers itself for a member, as a WebSocket
 *  upgrade from that host's origin. The mind's code never gets it. */
export const ITX_SOCKET_PATH = "/.iterate/itx";

/** `iterate/client` AS ONE BROWSER MODULE, on every host of a mind, at this build of the platform:
 *  a page with no build step imports it from here, and no import map pins it. The boundary sends
 *  it on to the mind, whose Worker answers it; the mind's code never gets it. */
export const CLIENT_MODULE_PATH = "/.iterate/client.js";

/** WHERE A MIND'S BIRTH STANDS, as a stream of server-sent events, on every host of the mind and
 *  for anyone: `{ status: "unborn" | "requested" | "failed" | "created" }` now and at each change,
 *  until `created`: the status alone, since anyone may read it. The boundary sends it on to the mind, whose Worker answers it. */
export const BIRTH_STATUS_PATH = "/.iterate/birth";

/** THE BASE PATH an app is served under, when what serves it strips a prefix from the URL the app
 *  sees: an app composes the paths the browser addresses with it (packages/ui
 *  `src/apps/base-path.ts`). Absent on a mind's own hostnames, where each app owns its origin. */
export const ITERATE_BASE_PATH_HEADER = "x-iterate-base-path";
