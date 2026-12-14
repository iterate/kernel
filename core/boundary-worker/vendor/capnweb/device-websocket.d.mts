// Unmodified browser/device-websocket.js and LICENSE.txt from /repos/capnweb
// at 6b8e554. The pinned npm package does not export the device transport.
import type { RpcTransportWithCustomEncoding } from "capnweb";

export const scalarDuplexProtocol: "capnweb.scalar.client.v3";
export function deviceWebSocketTransport(
  socket: WebSocket,
  selected: typeof scalarDuplexProtocol,
): RpcTransportWithCustomEncoding;
