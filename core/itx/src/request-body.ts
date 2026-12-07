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
