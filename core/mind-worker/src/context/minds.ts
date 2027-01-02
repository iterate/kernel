import { LookupHandle, type ItxHostRootContext, untilBodyEnds } from "core-itx";
import { type InvokeHandle, print } from "iterate/expression";
import { codedError, releaseRpcSessions } from "iterate/lib";
import { publishedMindOf } from "iterate/mind-identity-log";
import {
  isMindControlPlaneHostname,
  isMindId,
  PLATFORM_NAMESPACES,
  STATEMENTS_PATH,
} from "iterate/signed";
import type { StreamEvent } from "iterate/stream/processor";
import type { Door } from "iterate/workers";
import { assertDeliveryCaller, hopCaller } from "./hop-caller.ts";

export const MINDS_ROOT_DESCRIPTION =
  "another mind that lets this one in, by its control-plane hostname, as a row's target: `subscribe({ name, target: \"itx.minds.get('<hostname>').deliverEvents\" })` signs each event with this mind's key and adds it on that mind under /minds/<this mind's id><the event's path>, signed for the id that the log at that hostname proves; `.at('<path>').deliverEvents` adds it at that context of the other mind instead, when its rule lets this mind append there. Use `.at(path, recipientMindId)` to bind a subscription to that recipient; `itx.minds.get('<hostname or id>').fetch(request)` sends an https request to that mind signed as this one, five minutes, so its boundary stamps this mind as the caller (a WebSocket upgrade is refused on this path). A mind with no key (config `identity: \"simple\"`) signs nothing: its `.fetch(request)` carries the token of its meld with the mind at that hostname, which the vault keeps at /secrets/meld.<hostname> (iterate/simple-identity `meldOAuthOptions`), and it has no deliverEvents. It is `itx.fetch(request, { signFor: '<hostname>' })` of the context where dispatch starts, one Request and nothing more, so that context's rule for itx.fetch decides it: for loaded code that is the caller, wherever the call is spelled (`minds` is answered at the caller); a member's itx.cd(<context>) handle starts at that context, so there that context's fetch decides. A mask refuses it, and a narrow fetch passes the request on and nothing else, so the built-in does not sign it (a request that names a by-proxy secret is still signed by the secrets Worker for that proxy); a context signs wherever it can reach the built-in fetch unchanged, its own or another context's by itx.cd, exactly as it can fetch there: a table that masks its own fetch and leaves itx.cd('/') open has not narrowed fetch. The kernel's loop count does not cross a mind's edge: never answer another mind's request or event with one to that mind unless the app bounds the exchange itself (a nest of requests ends only at Cloudflare's limit, a 503 at about the 14th; a chain of events never ends)";

const NOT_SENT = [...PLATFORM_NAMESPACES, "mind-meld"];

const isContextPath = (path: unknown): path is string =>
  typeof path === "string" &&
  path.startsWith("/") &&
  (path === "/" ||
    path
      .split("/")
      .slice(1)
      .every((segment) => segment && segment !== "." && segment !== ".."));

export function mindsRoot(
  context: ItxHostRootContext,
  {
    mind,
    mindId,
    simple,
    boundary,
  }: {
    mind: string;
    mindId: string;
    simple?: boolean;
    boundary: () => Pick<Door, "signForMind">;
  },
) {
  const ownFetch = async (request: Request) => {
    const reply = (await context
      .context("/")
      .invoke(["itx", "fetch"], [request], hopCaller(context))) as Response;
    // Identity pages and receipts are read here. The response owns a root
    // RPC until its body finishes, including cancellation after a deadline.
    if (reply.body) return untilBodyEnds(reply, () => {}) as Response;
    releaseRpcSessions([reply]);
    return reply;
  };
  return {
    get: (peer: string) => {
      if ((!isMindControlPlaneHostname(peer) && !isMindId(peer)) || [mind, mindId].includes(peer))
        throw codedError(
          "INVALID_INPUT",
          "minds.get(mind): another mind's control-plane hostname, or its id, lowercase",
        );
      const delivery = (at?: string, expected?: string): InvokeHandle =>
        new LookupHandle(async (methodSteps) => {
          const [first, ...rest] = methodSteps;
          if (!at && Array.isArray(first) && first[0] === "at") {
            const [, path, recipient] = first;
            if (first.length === 3 && (typeof recipient !== "string" || !isMindId(recipient)))
              throw codedError("INVALID_INPUT", "at(path, recipient) requires a mind ID");
            if (first.length > 3 || !isContextPath(path))
              throw codedError(
                "INVALID_INPUT",
                "minds.get(hostname).at(path): a context's own path, with no empty, . or .. segment",
              );
            const target = delivery(path, recipient as string | undefined);
            return rest.length > 0 ? target.invoke(rest) : target;
          }
          const [call] = methodSteps;
          if (!at && methodSteps.length === 1 && Array.isArray(call) && call[0] === "fetch") {
            if (call.length !== 2)
              throw codedError(
                "INVALID_INPUT",
                "minds.get(hostname).fetch(request) takes one Request and nothing more",
              );
            return signedMindFetch(call[1], context, peer);
          }
          return deliver(methodSteps, at, expected);
        });
      const deliver = async (methodSteps: Parameters<InvokeHandle["invoke"]>[0], at?: string, expected?: string) => {
        const [call] = methodSteps;
        const method = Array.isArray(call) ? call[0] : undefined;
        if (methodSteps.length !== 1 || (method !== "deliverEvents" && method !== "deliverEvent"))
          throw new Error(
            `minds.get(hostname).${print(methodSteps)}: a mind answers deliverEvents(events) and deliverEvent(event), each also after at(path), and fetch(request)`,
          );
        if (simple)
          throw codedError(
            "INVALID_INPUT",
            `minds.get(hostname).${method}: this mind has no key and signs no event. Send it with minds.get(hostname).fetch(request), which carries this mind's meld with that mind`,
          );
        if (isMindId(peer))
          throw codedError(
            "INVALID_INPUT",
            `minds.get(<id>).${method}: name the mind by its control-plane hostname to send it events; an id alone serves fetch(request), whose URL says where`,
          );
        const sent = (call as unknown[])[1];
        await assertDeliveryCaller(
          context.caller().delivery,
          `minds.get(hostname).${method}`,
          JSON.stringify(sent),
        );
        const events = (method === "deliverEvents" ? sent : [sent]) as StreamEvent[];
        try {
          const published = await publishedMindOf(peer, ownFetch);
          if ("why" in published) throw new Error(`${peer} gave no identity: ${published.why}`);
          if (expected && published.expected !== expected)
            throw codedError("FORBIDDEN", "The hostname now identifies a different recipient");
          for (const event of events) {
            if (NOT_SENT.some((name) => event.type.startsWith(`events.iterate.com/${name}/`)))
              continue;
            const envelope = await boundary().signForMind({
              mind: published.expected,
              path: at || `/minds/${mindId}${event.path === "/" ? "" : event.path}`,
              type: event.type,
              payload: event.payload,
              about: [`${event.path}@${event.offset}`],
            });
            const answer = await ownFetch(
              new Request(`https://${peer}${STATEMENTS_PATH}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(envelope),
                redirect: "manual",
              }),
            );
            const text = await answer.text();
            if (answer.status !== 200)
              throw new Error(
                `${peer} answered ${answer.status} to ${event.path}@${event.offset}: ${text.slice(0, 500)}`,
              );
          }
        } catch (error) {
          console.info({ event: "minds.delivery-failed", peer, message: String(error) });
          throw error;
        }
      };
      return delivery();
    },
  };
}

async function signedMindFetch(
  input: unknown,
  context: Pick<ItxHostRootContext, "invokeAs" | "caller">,
  peer: string,
): Promise<Response> {
  if (!(input instanceof Request))
    throw codedError("INVALID_INPUT", "minds.get(hostname).fetch(request): one Request");
  const url = new URL(input.url);
  if (url.protocol !== "https:")
    throw codedError("INVALID_INPUT", "minds.get(hostname).fetch(request): an https URL");
  if (input.headers.get("upgrade")?.toLowerCase() === "websocket")
    throw codedError(
      "INVALID_INPUT",
      "minds.get(hostname).fetch(request): no WebSocket: a socket cannot come back across the signing call",
    );
  const method = input.method.toUpperCase();
  const request = new Request(url.href, {
    method: input.method,
    headers: input.headers,
    body: method === "GET" || method === "HEAD" ? null : input.body,
    redirect: "manual",
    duplex: "half",
  } as RequestInit);
  return (await context.invokeAs(context.caller(), [
    "itx",
    ["fetch", request, { signFor: peer }],
  ])) as Response;
}
