import { errorCode, noSitePage } from "iterate/lib";
import {
  ITERATE_FACET_SOCKET_EDGE_HEADER,
  ITERATE_FACET_SOCKET_META_HEADER,
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_FACET_HEADER,
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_META_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
} from "iterate/mind-ingress";
import type { Caller } from "./caller.ts";
import { firstPartyFacetClassOf } from "./first-party-facets.ts";
import {
  FETCH_UPGRADE_CONTEXT_HEADER,
  FETCH_UPGRADE_RESUMABLE_HEADER,
  FETCH_UPGRADE_SOCKET_HEADER,
  holdSocketAnswer,
  spliceEyeballAnswer,
} from "./context/fetch-upgrade.ts";
import { implicitRootsAt, resolveItxExpression } from "./context/itx-expression-rewriting.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { ITX_EXPRESSION_FETCH_HEADER, itxExpressionEndingInFetch } from "./context/rpc-stubs.ts";
import { contextReach, statelessResolverFor } from "./context/stateless-context.ts";
import { matchFetchRoute } from "./fetch-routes.ts";
import { contexts } from "./host.ts";
import { statelessExpressionFetch } from "./iterate-context.ts";
import { expressionFetchErrorAnswer, failedPageAnswer } from "./unavailable.ts";

const SERVE_HEADERS = [
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_FACET_HEADER,
  ITERATE_SERVE_META_HEADER,
];

const withoutServeHeader =
  (next: (answer: Response) => Response) =>
  (answer: Response): Response => {
    if (!SERVE_HEADERS.some((name) => answer.headers.has(name))) return next(answer);
    const headers = new Headers(answer.headers);
    for (const name of SERVE_HEADERS) headers.delete(name);
    return next(
      new Response(answer.body, {
        status: answer.status,
        statusText: answer.statusText,
        headers,
        webSocket: answer.webSocket,
      }),
    );
  };

export function fetchUpgradeLegResponse(request: Request): Promise<Response> | null {
  const context = request.headers.get(FETCH_UPGRADE_CONTEXT_HEADER);
  if (!context) return null;
  const leg = request.headers.has(FETCH_UPGRADE_SOCKET_HEADER);
  const fetchUpgrade =
    request.headers.has(ITX_EXPRESSION_FETCH_HEADER) &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (!leg && !fetchUpgrade) return null;
  return contexts().getByName(context).fetch(request);
}

export async function serveHostRequest(args: {
  ctx: ExecutionContext;
  request: Request;
  caller: Caller;
  unserved?: (reason: "no-ingress" | "no-rule" | "stub-offline") => Response;
  birthFailure?: () => Promise<string | null>;
  memberRequest?: true;
  ingressOnly?: true;
}): Promise<Response> {
  const { ctx, caller, unserved } = args;
  if (args.memberRequest && !caller.principal) return new Response("Sign in\n", { status: 401 });
  const namespace = contexts();
  let { request } = args;
  const isWebSocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const serveToken = isWebSocket ? crypto.randomUUID() : null;
  {
    const headers = new Headers(request.headers);
    for (const name of SERVE_HEADERS) headers.delete(name);
    headers.delete(ITERATE_FACET_SOCKET_META_HEADER);
    headers.delete(ITERATE_FACET_SOCKET_EDGE_HEADER);
    if (isWebSocket) {
      headers.set(FETCH_UPGRADE_RESUMABLE_HEADER, "1");
      if (serveToken) headers.set(ITERATE_SERVE_TOKEN_HEADER, serveToken);
    }
    request = new Request(request, { headers });
  }
  const held = (answer: Response) => {
    const spliced = spliceEyeballAnswer(answer, (path) =>
      namespace.getByName(DurableObjectNameCodec.address(path).name),
    );
    return spliced === answer ? holdSocketAnswer(answer) : spliced;
  };
  const resolverUnder = (callerThere: Caller) =>
    statelessResolverFor({
      namespace,
      address: DurableObjectNameCodec.address("/"),
      caller: callerThere,
      ctx,
    });
  let label = "";
  try {
    const reach = contextReach({ namespace, ctx, rootReader: isWebSocket ? "upgrade" : "http" });
    const { routing, rules } = await reach.snapshotOf("/");
    const route =
      args.memberRequest || args.ingressOnly ? null : matchFetchRoute(routing.fetchRoutes, request);
    if (route?.authRequirement && !caller.principal)
      return new Response("Sign in\n", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="iterate"' },
      });
    if (route)
      return held(
        await statelessExpressionFetch(
          resolverUnder({
            principal: null,
            app: true,
            cause: caller.cause,
            person: caller.person,
            mind: caller.mind,
          }),
          () => route.target,
          request,
          JSON.stringify(route.target),
        ),
      );
    if (!routing.ingressTarget) {
      ctx.waitUntil(reach.contextOf("/").read(0, 1));
      if (unserved) return unserved("no-ingress");
      const birthFailure = await args.birthFailure?.().catch(() => null);
      return new Response(noSitePage(birthFailure), { status: 404 });
    }
    label = JSON.stringify(routing.ingressTarget);
    const ingress = itxExpressionEndingInFetch(routing.ingressTarget);
    resolveItxExpression(() => rules, ingress, implicitRootsAt("/"));
    const { memberRequest: _callerMemberRequest, ...baseCaller } = caller;
    const answer = await resolverUnder({
      ...baseCaller,
      runsRow: true,
      ingressHandoff: true,
      ...(args.memberRequest && { memberRequest: true }),
    }).invoke(ingress, request);
    if (
      unserved &&
      answer instanceof Response &&
      answer.headers.has("x-iterate-rpc-stub-offline")
    ) {
      await answer.body?.cancel();
      return unserved("stub-offline");
    }
    if (!(answer instanceof Response))
      return new Response(`expression fetch: ${JSON.stringify(answer)}\n`);
    const asks =
      serveToken && answer.headers.get(ITERATE_SERVE_TOKEN_HEADER) === serveToken
        ? answer.headers.get(ITERATE_SERVE_HEADER)
        : null;
    if (asks === "facet-socket") {
      const path = answer.headers.get(ITERATE_SERVE_CONTEXT_HEADER);
      const facet = answer.headers.get(ITERATE_SERVE_FACET_HEADER);
      const meta = answer.headers.get(ITERATE_SERVE_META_HEADER);
      await answer.body?.cancel();
      if (!path || !facet) {
        return new Response("facetSocket: missing path or facet\n", { status: 400 });
      }
      if (facet === "core" || facet === "activities" || firstPartyFacetClassOf(facet)) {
        return new Response(`facetSocket: "${facet}" is a reserved facet\n`, { status: 403 });
      }
      const headers = new Headers(args.request.headers);
      for (const name of SERVE_HEADERS) headers.delete(name);
      headers.delete(ITERATE_FACET_SOCKET_META_HEADER);
      headers.set(ITERATE_FACET_SOCKET_EDGE_HEADER, "1");
      if (meta !== null) headers.set(ITERATE_FACET_SOCKET_META_HEADER, meta);
      const forwarded = new Request(args.request, { headers });
      const upgraded = await resolverUnder({
        ...baseCaller,
        app: undefined,
      }).invoke(["itx", ["cd", path], "facets", ["get", facet], "fetch"], forwarded);
      if (!(upgraded instanceof Response)) {
        return new Response("facetSocket: facet did not return a Response\n", { status: 502 });
      }
      return withoutServeHeader((r) => r)(upgraded);
    }
    return withoutServeHeader(held)(answer);
  } catch (error) {
    const code = errorCode(error);
    if (unserved && code === "NO_ITX_EXPRESSION_MATCH") {
      console.info({
        event: "itx.host-ingress-unresolved",
        ingress: label,
        message: error instanceof Error ? error.message.slice(0, 300) : String(error),
      });
      return unserved("no-rule");
    }
    if (unserved && code === "RPC_STUB_OFFLINE") return unserved("stub-offline");
    return await failedPageAnswer(args.request, expressionFetchErrorAnswer(error, label, "/"), error);
  }
}
