// Workaround: workerd neuters forwarded request bodies when the answer leaves; buffer/copy so the body survives.
export function requestWithOwnedBody(request: Request, where: string): Request {
  if (!request.body || request.method === "GET" || request.method === "HEAD") return request;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  request.body.pipeTo(writable, { preventAbort: true }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const afterAnswer = message === "Can't read from request stream after response has been sent.";
    console.info({ event: "request-body-unread", where, afterAnswer, message });
    (afterAnswer ? writable.close() : writable.abort(error)).catch(() => {});
  });
  return new Request(request, { body: readable, duplex: "half" } as RequestInit);
}

/** A request to send more than once: each send takes one branch of a tee of the body, and the
 *  spare waits for the next; `release` lets the spare go. */
export function resendableRequest(request: Request): { send: () => Request; release: () => void } {
  let spare = request;
  return {
    send() {
      if (!spare.body) return spare;
      const [now, later] = spare.body.tee();
      const sent = new Request(spare, { body: now, duplex: "half" } as RequestInit);
      spare = new Request(spare, { body: later, duplex: "half" } as RequestInit);
      return sent;
    },
    release: () => void spare.body?.cancel().catch(() => {}),
  };
}
