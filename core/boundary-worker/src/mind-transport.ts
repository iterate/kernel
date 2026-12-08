import type { MindConfig } from "iterate/mind-config";
import { boundaryConfigOf } from "./config.ts";
import type { Env } from "./env.ts";
import type { MindTransport } from "./http.ts";
import { PROVIDED_MIND_DIAL_HEADER } from "./provided-mind.ts";

export function mindTransportOf(env: Env): MindTransport {
  const { topology } = boundaryConfigOf(env);
  if (topology === "full-cloudflare") {
    const mind = bindingOf(env.MIND, "MIND", topology);
    return {
      ...baseOf(mind),
      fetch: (request) => mind.fetch(request),
      verifyTicketSession: (token) => mind.verifyTicketSession!(token),
      verifyAnonymousSession: (token) => mind.verifyAnonymousSession!(token),
    };
  }
  const provided = bindingOf(env.PROVIDED_MIND, "PROVIDED_MIND", topology).getByName("mind");
  return {
    ...baseOf(provided),
    fetch: (request) => provided.fetch(markedRequest(request, false)),
    verifyTicketSession: (token) => provided.verifyTicketSession!(token),
    verifyAnonymousSession: (token) => provided.verifyAnonymousSession!(token),
    link: (dial) => provided.fetch(markedRequest(dial, true)),
    appendOrKeep: (path, fact) => provided.appendOrKeep(path, fact),
    linked: (after) => provided.linked(after),
  };
}

function baseOf(
  target: Pick<MindTransport, "append" | "runAct" | "arriveEmail" | "emailForwardRequest" | "api">,
) {
  return {
    append: (path: string, events: Parameters<MindTransport["append"]>[1], fromAuth?: boolean) =>
      target.append(path, events, fromAuth),
    runAct: (held: Parameters<MindTransport["runAct"]>[0]) => target.runAct(held),
    arriveEmail: (mail: Parameters<MindTransport["arriveEmail"]>[0]) => target.arriveEmail(mail),
    emailForwardRequest: (wait: Parameters<MindTransport["emailForwardRequest"]>[0]) =>
      target.emailForwardRequest(wait),
    api: (who: Parameters<MindTransport["api"]>[0]) => target.api(who),
  };
}

function bindingOf<Binding>(
  binding: Binding | undefined,
  name: string,
  topology: MindConfig["topology"],
) {
  if (!binding) throw new Error(`the boundary of a ${topology} stack has no ${name} binding`);
  return binding;
}

function markedRequest(request: Request, dial: boolean) {
  const headers = new Headers(
    dial ? [...request.headers].filter(([name]) => !name.startsWith("x-itx-")) : request.headers,
  );
  if (dial) headers.set(PROVIDED_MIND_DIAL_HEADER, "1");
  else headers.delete(PROVIDED_MIND_DIAL_HEADER);
  return new Request(request, { headers });
}
