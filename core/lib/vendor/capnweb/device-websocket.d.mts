// Unmodified browser/device-websocket.js and LICENSE.txt from /repos/capnweb
// at 2a7f68d. The pinned npm package does not export the device transport.
import type { RpcTransportWithCustomEncoding } from "capnweb";

export const binaryWritesProtocol: "capnweb.writes.v1";
export const byteCallsProtocol: "capnweb.scalar.client.v4";
export function deviceWebSocketTransport(
  socket: WebSocket,
  selected: typeof binaryWritesProtocol | typeof byteCallsProtocol,
): RpcTransportWithCustomEncoding;
