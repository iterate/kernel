// Unmodified browser/device-websocket.js and LICENSE.txt from /repos/capnweb
// at 8672ca5. The pinned npm package does not export the device transport.
import type { RpcTransportWithCustomEncoding } from "capnweb";

export const binaryWritesProtocol: "capnweb.writes.v1";
export const scalarDuplexProtocol: "capnweb.scalar.client.v3";
export const byteCallsProtocol: "capnweb.scalar.client.v4";
export function deviceWebSocketTransport(
  socket: WebSocket,
  selected: typeof binaryWritesProtocol | typeof scalarDuplexProtocol | typeof byteCallsProtocol,
): RpcTransportWithCustomEncoding;
