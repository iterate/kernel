import { errorCode, noSitePage } from "iterate/lib";
import { z } from "zod";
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
  mcpRun?: (message: Request, caller: Caller) => Promise<Response>;
  mcpServer?: (
    request: Request,
    caller: Caller,
    server: MCPServerAsked,
    call: (client: unknown, method: string, args: unknown[]) => Promise<unknown>,
  ) => Promise<Response>;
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
    const route = args.memberRequest ? null : matchFetchRoute(routing.fetchRoutes, request);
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
    const forMcpServer =
      args.mcpServer && MCP_SERVER_PATHS.has(new URL(request.url).pathname)
        ? request.clone()
        : undefined;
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
    const mcpServer = args.mcpServer && forMcpServer && asks === "mcp-server" && args.mcpServer;
    // Never awaited: cancelling one tee branch settles only when the other branch ends.
    if (!mcpServer) forMcpServer?.body?.cancel().catch(() => {});
    if (mcpServer && forMcpServer) {
      const asked = MCPServerAsked.safeParse(await answer.json().catch(() => null));
      if (!asked.success) {
        forMcpServer.body?.cancel().catch(() => {});
        return new Response("This app asked for an MCP server and named no method for it\n", {
          status: 502,
          headers: { "Cache-Control": "no-store" },
        });
      }
      const { target } = asked.data;
      const config = resolverUnder({ ...caller, runsRow: true, mcpServer: true });
      return await mcpServer(forMcpServer, caller, asked.data, (client, method, callArgs) =>
        config.invoke([
          ...routing.ingressTarget!,
          ["mcpCall", target, [client], method, callArgs],
        ] as never),
      );
    }
    if (args.mcpRun && asks === "mcp-run")
      return await mcpRunAnswer({ ...args, mcpRun: args.mcpRun }, answer);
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

const MCP_SERVER_PATHS: ReadonlySet<string> = new Set([
  "/mcp",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

const MCPServerAsked = z.object({
  target: z.string().regex(/^[A-Za-z_$][\w$]{0,63}$/),
  for: z.enum(["members", "people"]).default("members"),
  name: z.string().min(1).max(64).optional(),
});
export type MCPServerAsked = z.infer<typeof MCPServerAsked>;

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

const MAX_MCP_RUN_MESSAGE_BYTES = 1024 * 1024;

async function mcpRunAnswer(
  args: {
    request: Request;
    caller: Caller;
    mcpRun: (message: Request, caller: Caller) => Promise<Response>;
  },
  answer: Response,
): Promise<Response> {
  const { request, caller } = args;
  const refuse = async (body: string, status: number, headers?: Record<string, string>) => {
    await answer.body?.cancel();
    return new Response(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
  };
  if (!caller.principal)
    return refuse("Sign in\n", 401, { "WWW-Authenticate": 'Bearer realm="iterate"' });
  if (request.method !== "POST") return refuse("Method not allowed\n", 405, { allow: "POST" });
  const message = await textUpTo(answer, MAX_MCP_RUN_MESSAGE_BYTES);
  if (!message)
    return new Response("This app's MCP run is too long\n", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  const body = message.text;
  if (!isMcpRunMessage(body))
    return new Response("This app asked for an MCP run with no call of the tool `run`\n", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  const url = new URL(request.url);
  return args.mcpRun(mcpRunRequest(url, body, request.headers.get("mcp-protocol-version")), {
    ...caller,
    via: { appPage: url.hostname },
  });
}

export function mcpRunRequest(url: URL, body: string, protocolVersion: string | null): Request {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-method": "tools/call",
    "mcp-name": "run",
  });
  if (protocolVersion) headers.set("mcp-protocol-version", protocolVersion);
  return new Request(url, { method: "POST", headers, body });
}

function isMcpRunMessage(body: string): boolean {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return false;
  }
  const call = message as {
    id?: unknown;
    method?: unknown;
    params?: { name?: unknown; arguments?: { script?: unknown } };
  } | null;
  return Boolean(
    call &&
    !Array.isArray(call) &&
    (typeof call.id === "string" || typeof call.id === "number") &&
    call.method === "tools/call" &&
    call.params?.name === "run" &&
    typeof call.params.arguments?.script === "string",
  );
}

async function textUpTo(answer: Response, limit: number): Promise<{ text: string } | undefined> {
  if (!answer.body) return { text: "" };
  const reader = answer.body.getReader();
  const decoder = new TextDecoder();
  let read = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode() };
    read += value.byteLength;
    if (read > limit) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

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
