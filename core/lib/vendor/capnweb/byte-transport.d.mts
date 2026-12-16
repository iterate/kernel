// Unmodified browser/byte-transport.js and LICENSE.txt from /repos/capnweb
// at 9affe2838e69b9964b19b75042d14953c43a2620. The pinned npm package does not export the byte transport.
import type { RpcTransportWithCustomEncoding } from "capnweb";

export const binaryWritesProtocol: "capnweb.writes.v1";
export const byteCallsProtocol: "capnweb.scalar.client.v4";
export function byteWebSocketTransport(
  socket: WebSocket,
  selected: typeof binaryWritesProtocol | typeof byteCallsProtocol,
): RpcTransportWithCustomEncoding;
