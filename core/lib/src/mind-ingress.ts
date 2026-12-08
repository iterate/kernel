export const ITERATE_CONTROL_PLANE_HOSTNAME_HEADER = "x-iterate-control-plane-hostname";

export const ITERATE_MIND_ZONE_HEADER = "x-iterate-mind-zone";

export const ITERATE_VISITOR_HEADER = "x-iterate-visitor";

/** Minimal kernel Layer-0 browser SDK (`globalThis.iterate`, `@iterate-com/capnweb`, Clerk-style
 *  OAuth PKCE, reconnecting RPC + heartbeat), served from `https://iterate.<domain>/sdk.js` with
 *  CORS `*` and immutable content-addressed `?v=<hash>` caching. */
export const SDK_MODULE_PATH = "/sdk.js";

/** The Cap'n Web of `SDK_MODULE_PATH` as a classic script (`globalThis.__capnweb`), for a frame
 *  whose bootstrap runs before any module: `https://iterate.<domain>/capnweb.js`, CORS `*`. */
export const CAPNWEB_SCRIPT_PATH = "/capnweb.js";

/** WHERE A MIND'S BIRTH STANDS, as a stream of server-sent events on the control-plane hostname
 *  (`https://iterate.<domain>/birth`): `{ status: "unborn" | "requested" | "failed" | "created" }`. */
export const BIRTH_STATUS_PATH = "/birth";

export const TICKET_REDEEM_PATH = "/api/ticket";

export const ITERATE_SERVE_HEADER = "x-iterate-serve";

export const ITERATE_SERVE_TOKEN_HEADER = "x-iterate-serve-token";

export const ITERATE_SERVE_CONTEXT_HEADER = "x-iterate-serve-context";

export const ITERATE_SERVE_FACET_HEADER = "x-iterate-serve-facet";

export const ITERATE_SERVE_META_HEADER = "x-iterate-serve-meta";

export const ITERATE_FACET_SOCKET_META_HEADER = "x-iterate-facet-socket-meta";

export const ITERATE_FACET_SOCKET_EDGE_HEADER = "x-iterate-facet-socket-edge";

export const ITERATE_BASE_PATH_HEADER = "x-iterate-base-path";
