import { errorCode, relayedCloseCode, reportIssue, truncateCloseReason } from "iterate/lib";
import {
  failureKind,
  isPlatformFailureKind,
  ONCE_NOW,
  retryPlatformFailures,
} from "iterate/platform-retry";

/** What the secret's object answers for one frame: the frame with the secret in it, or why not. */
export type FrameFill = { frame: string } | { refused: string };

/** The part of a WebSocket the relay uses, so a test can hand it plain objects. */
export type RelayedSocket = {
  binaryType?: string;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
};

/** THE RELAY OF A WEBSOCKET WHOSE CALLER'S FRAMES CARRY A SECRET (`SECRET_FRAMES_HEADER`). Both
 *  sockets are accepted already. A text frame from the caller with no `getSecret(` in it, a binary
 *  frame, and every frame from the service go across as they came, with no copy and no parse. A
 *  caller's frame with a placeholder waits for `fill` (one call to the secret's object), and the
 *  frames sent after it wait behind it, so the service gets them in the caller's order. A refused
 *  fill closes both sockets with 1008 and the refusal: the placeholder is never sent as written.
 *  A close or error on either side closes the other. */
export function relayFillingFrames(
  service: RelayedSocket,
  caller: RelayedSocket,
  fill: (frame: string) => Promise<FrameFill>,
  where: { path: string; url: string },
): void {
  // A binary frame arrives as a Blob by default, which `send` would write as text: take bytes.
  for (const socket of [service, caller]) socket.binaryType = "arraybuffer";
  let behind: Promise<void> = Promise.resolve();
  let waiting = 0;
  let ended = false;
  const end = (code: number, reason: string) => {
    if (ended) return;
    ended = true;
    for (const socket of [service, caller])
      try {
        socket.close(relayedCloseCode(code), truncateCloseReason(reason));
      } catch {
        // Already closed from its own side: nothing is left to close.
      }
  };
  const toService = (data: unknown) => {
    if (ended) return;
    try {
      service.send(data as string | ArrayBuffer);
    } catch {
      end(1011, "the service's socket took no more frames");
    }
  };
  const filled = async (frame: string): Promise<FrameFill> => {
    try {
      return await retryPlatformFailures(() => fill(frame), {
        area: "secrets.frame-fill",
        schedule: ONCE_NOW,
        idempotent: true,
        kind: failureKind,
        describe: () => where,
      });
    } catch (error) {
      if (!isPlatformFailureKind(failureKind(error)))
        reportIssue("secrets.frame-fill-failed", error, { ...where, code: errorCode(error) });
      return { refused: "itx.fetch: the vault could not fill this frame now; dial again" };
    }
  };
  caller.addEventListener("message", ({ data }) => {
    const fills = typeof data === "string" && data.includes("getSecret(");
    if (!fills && !waiting) return toService(data);
    waiting += 1;
    behind = behind
      .then(async () => {
        if (!fills) return toService(data);
        const answer = await filled(data as string);
        if ("frame" in answer) return toService(answer.frame);
        console.info({ event: "secret.frame-refused", ...where, refused: answer.refused });
        end(1008, answer.refused);
      })
      .finally(() => {
        waiting -= 1;
      });
  });
  service.addEventListener("message", ({ data }) => {
    if (ended) return;
    try {
      caller.send(data as string | ArrayBuffer);
    } catch {
      end(1011, "the caller's socket took no more frames");
    }
  });
  caller.addEventListener("close", ({ code, reason }) => end(code, reason));
  service.addEventListener("close", ({ code, reason }) => end(code, reason));
  caller.addEventListener("error", () => end(1011, "the caller's socket failed"));
  service.addEventListener("error", () => end(1011, "the service's socket failed"));
}
