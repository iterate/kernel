import { expect, test, vi } from "vitest";
import { type FrameFill, relayFillingFrames, type RelayedSocket } from "./frame-relay.ts";

const WHERE = { path: "/secrets/muse", url: "https://api.meta.ai/v1/voice/realtime" };
const HANDSHAKE = '{"authorization":{"access_token":"getSecret(\\"/secrets/muse\\")"}}';

function fakeSocket() {
  const listeners = new Map<string, ((event: never) => void)[]>();
  const sent: unknown[] = [];
  const closed: [number | undefined, string | undefined][] = [];
  const socket: RelayedSocket & {
    sent: unknown[];
    closed: typeof closed;
    emit(type: string, event: object): void;
  } = {
    sent,
    closed,
    send: (data) => void sent.push(data),
    close: (code, reason) => void closed.push([code, reason]),
    addEventListener: (type: string, listener: (event: never) => void) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    emit: (type, event) => {
      for (const listener of listeners.get(type) ?? []) listener(event as never);
    },
  };
  return socket;
}

function relay(fill: (frame: string) => Promise<FrameFill>) {
  const service = fakeSocket();
  const caller = fakeSocket();
  relayFillingFrames(service, caller, fill, WHERE);
  return { service, caller };
}

test("frames without a placeholder cross at once both ways, untouched, and no fill is asked", () => {
  const fill = vi.fn(async (frame: string) => ({ frame }));
  const { service, caller } = relay(fill);
  expect([service.binaryType, caller.binaryType]).toEqual(["arraybuffer", "arraybuffer"]);
  const audio = new ArrayBuffer(8);
  caller.emit("message", { data: '{"type":"input_audio_buffer.append"}' });
  caller.emit("message", { data: audio });
  service.emit("message", { data: '{"type":"session.created"}' });
  expect({ toService: service.sent, toCaller: caller.sent, fills: fill.mock.calls }).toEqual({
    toService: ['{"type":"input_audio_buffer.append"}', audio],
    toCaller: ['{"type":"session.created"}'],
    fills: [],
  });
});

test("a frame with a placeholder goes filled, and the frames sent behind it wait for it, in order", async () => {
  let release!: () => void;
  const fill = vi.fn(
    (frame: string) =>
      new Promise<FrameFill>((done) => {
        release = () => done({ frame: frame.replace(/getSecret\(\\"[^)]+\)/, "muse-key-aaaa") });
      }),
  );
  const { service, caller } = relay(fill);
  caller.emit("message", { data: HANDSHAKE });
  caller.emit("message", { data: "after" });
  await vi.waitFor(() => expect(fill).toHaveBeenCalledOnce());
  expect(service.sent).toEqual([]);
  release();
  await vi.waitFor(() => expect(service.sent).toHaveLength(2));
  caller.emit("message", { data: "later" });
  expect(service.sent).toEqual([
    '{"authorization":{"access_token":"muse-key-aaaa"}}',
    "after",
    "later",
  ]);
});

test("a refused fill closes both sockets with 1008 and the refusal, and sends nothing on", async () => {
  const { service, caller } = relay(async () => ({ refused: "itx.fetch: not this field" }));
  caller.emit("message", { data: HANDSHAKE });
  caller.emit("message", { data: "after" });
  await vi.waitFor(() => expect(service.closed).toHaveLength(1));
  expect({ sent: service.sent, service: service.closed, caller: caller.closed }).toEqual({
    sent: [],
    service: [[1008, "itx.fetch: not this field"]],
    caller: [[1008, "itx.fetch: not this field"]],
  });
});

test("a fill that fails closes both sockets with 1008 and says to dial again", async () => {
  const { service, caller } = relay(async () => {
    throw new Error("boom");
  });
  caller.emit("message", { data: HANDSHAKE });
  await vi.waitFor(() => expect(caller.closed).toHaveLength(1));
  expect(caller.closed).toEqual([
    [1008, "itx.fetch: the vault could not fill this frame now; dial again"],
  ]);
  expect(service.sent).toEqual([]);
});

test("a close on either side closes the other once, with a code a socket may send", () => {
  const { service, caller } = relay(async (frame) => ({ frame }));
  service.emit("close", { code: 1006, reason: "gone" });
  caller.emit("close", { code: 1000, reason: "" });
  expect({ service: service.closed, caller: caller.closed }).toEqual({
    service: [[1011, "gone"]],
    caller: [[1011, "gone"]],
  });
});
