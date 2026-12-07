import { errorCode, noSitePage } from "iterate/lib";
import { stampedExpiryOf } from "iterate/principal";
import {
  ITERATE_SERVE_ADMITS_HEADER,
  ITERATE_SERVE_THREADS_HEADER,
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
  ITX_SOCKET_PATH,
} from "iterate/mind-ingress";
import type { Caller } from "./caller.ts";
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
import { personItxSession } from "./person-context.ts";
import { shareItxSession } from "./shares.ts";
import { refuseNonSessionUpgrade, serveSession } from "./session.ts";
import { expressionFetchErrorAnswer, failedPageAnswer } from "./unavailable.ts";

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
  itxSessions?: true;
  memberRequest?: true;
  ingressOnly?: true;
}): Promise<Response> {
  const { ctx, caller, unserved } = args;
  if (args.memberRequest && !caller.principal) return new Response("Sign in\n", { status: 401 });
  const namespace = contexts();
  let { request } = args;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const headers = new Headers(request.headers);
    headers.set(FETCH_UPGRADE_RESUMABLE_HEADER, "1");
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
    const reach = contextReach({ namespace, ctx });
    const { routing, rules } = await reach.snapshotOf("/");
    const route =
      args.memberRequest || args.ingressOnly ? null : matchFetchRoute(routing.fetchRoutes, request);
    const { pathname } = new URL(request.url);
    if (pathname === ITX_SOCKET_PATH && (route || !args.itxSessions))
      return new Response("Not found\n", { status: 404 });
    if (route?.authRequirement && !caller.principal)
      return new Response("Sign in\n", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="iterate"' },
      });
    if (route)
      return withoutServeHeader(held)(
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
    if (pathname === ITX_SOCKET_PATH) {
      const share = new URL(request.url).searchParams.get("share");
      return share === null
        ? await itxSession(args)
        : shareItxSession({ ctx, request: args.request, path: share });
    }
    if (
      args.itxSessions &&
      pathname === "/itx" &&
      caller.principal &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket"
    )
      return await itxSession(args);
    const serveToken = crypto.randomUUID();
    const { memberRequest: _callerMemberRequest, ...baseCaller } = caller;
    const answer = await resolverUnder({
      ...baseCaller,
      runsRow: true,
      serveToken,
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
      answer.headers.get(ITERATE_SERVE_TOKEN_HEADER) === serveToken
        ? answer.headers.get(ITERATE_SERVE_HEADER)
        : null;
    const serve = args.itxSessions && asks;
    if (serve === "person-itx") {
      const path = answer.headers.get(ITERATE_SERVE_CONTEXT_HEADER);
      const admits = answer.headers.get(ITERATE_SERVE_ADMITS_HEADER);
      const threads = answer.headers.get(ITERATE_SERVE_THREADS_HEADER) === "1";
      await answer.body?.cancel();
      return await personItxSession({ ctx, request: args.request, path, admits, threads });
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

const SERVE_HEADERS = [
  ITERATE_SERVE_HEADER,
  ITERATE_SERVE_TOKEN_HEADER,
  ITERATE_SERVE_CONTEXT_HEADER,
  ITERATE_SERVE_ADMITS_HEADER,
  ITERATE_SERVE_THREADS_HEADER,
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

async function itxSession(args: {
  ctx: ExecutionContext;
  request: Request;
  caller: Caller;
}): Promise<Response> {
  const { request, caller } = args;
  const url = new URL(request.url);
  const endsAt = stampedExpiryOf(request);
  if (!caller.principal || !endsAt)
    return new Response("Sign in\n", {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="iterate"', "Cache-Control": "no-store" },
    });
  const refused = refuseNonSessionUpgrade(request, url.origin, "the page's itx");
  if (refused) return refused;
  return serveSession(args.ctx, {
    caller: { ...caller, via: { appPage: url.hostname } },
    endsAt,
    endReason: "the sign-in for this session ended: sign in again",
    stateless: true,
  });
}
