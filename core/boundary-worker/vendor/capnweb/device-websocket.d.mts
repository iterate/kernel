// Unmodified browser/device-websocket.js and LICENSE.txt from /repos/capnweb
// at e7249c6. The pinned npm package does not export the device transport.
import type { RpcTransportWithCustomEncoding } from "capnweb";

export const scalarDuplexProtocol: "capnweb.scalar.client.v3";
export const byteCallsProtocol: "capnweb.scalar.client.v4";
export function deviceWebSocketTransport(
  socket: WebSocket,
  selected: typeof scalarDuplexProtocol | typeof byteCallsProtocol,
): RpcTransportWithCustomEncoding;
