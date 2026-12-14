//#region src/encoding.ts
/** Encode exactly the bytes in a view, using Cap'n Web's unpadded spelling. */
function encodeBase64(bytes) {
	if (bytes.toBase64) return bytes.toBase64({ omitPadding: true });
	if (typeof Buffer !== "undefined") return (bytes instanceof Buffer ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).toString("base64").replace(/=+$/, "");
	let binary = "";
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
	return btoa(binary).replace(/=+$/, "");
}
const DEFAULT_LIMITS = {
	maxBigIntDigits: 16384,
	maxDepth: 256,
	maxMessageSize: 33554432
};
//#endregion
//#region src/device-codec.ts
const bytesReply = 1;
const bytesWrite = 2;
const bytesCall = 3;
const push32 = 16;
const stream32 = 17;
const push53 = 18;
const stream53 = 19;
const pull = 20;
const release = 21;
const resolve32 = 22;
const resolve53 = 23;
const headerSize = 5;
function safe(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0);
}
function i32(value) {
	return (value | 0) === value;
}
function control(tag, value) {
	const buffer = /* @__PURE__ */ new ArrayBuffer(headerSize), view = new DataView(buffer);
	view.setUint8(0, tag);
	view.setInt32(1, value, true);
	return buffer;
}
function jsonWithBytes(message) {
	return JSON.stringify(message, (_key, value) => {
		if (Array.isArray(value) && value[0] === "bytes" && value[1] instanceof Uint8Array) {
			const base64 = encodeBase64(value[1]);
			return value.length === 3 ? [
				"bytes",
				base64,
				value[2]
			] : ["bytes", base64];
		}
		return value;
	});
}
/** Encode the scalar wire profiles. Also used by the optional batching adapter. */
function outgoing(message, allow, rawWrites = false, byteCalls = false) {
	if (Array.isArray(message)) {
		const [command, expression] = message;
		if ((command === "push" || command === "stream") && message.length === 2 && Array.isArray(expression) && expression.length === 4) {
			const [tag, target, path, args] = expression;
			if (tag === "pipeline" && Array.isArray(path) && path.length === 1 && Array.isArray(args) && args.length === 1) {
				const [name] = path, [value] = args;
				if (rawWrites && (command === "stream" || byteCalls) && safe(target) && i32(target) && name === "write" && Array.isArray(value) && value.length === 2 && value[0] === "bytes" && value[1] instanceof Uint8Array) {
					const bytes = value[1], frame = new Uint8Array(headerSize + bytes.byteLength);
					frame[0] = command === "stream" ? bytesWrite : bytesCall;
					new DataView(frame.buffer).setInt32(1, target, true);
					frame.set(bytes, headerSize);
					return frame.buffer;
				}
				if (allow && target === 0 && typeof name === "string" && name.length > 0 && name.length <= 63 && !/[^\x21-\x7e]|["\\]/.test(name) && safe(value) && allow(name)) {
					const narrow = i32(value), offset = narrow ? headerSize : 9;
					const buffer = new ArrayBuffer(offset + name.length), view = new DataView(buffer);
					view.setUint8(0, command === "push" ? narrow ? push32 : push53 : narrow ? stream32 : stream53);
					if (narrow) view.setInt32(1, value, true);
					else view.setBigInt64(1, BigInt(value), true);
					for (let i = 0; i < name.length; ++i) view.setUint8(offset + i, name.charCodeAt(i));
					return buffer;
				}
			}
		} else if (allow && safe(expression) && i32(expression)) {
			if (command === "pull" && message.length === 2) return control(pull, expression);
			if (command === "release" && message.length === 3 && message[2] === 1) return control(release, expression);
		}
	}
	return rawWrites ? jsonWithBytes(message) : JSON.stringify(message);
}
/** Decode device messages before passing their expressions to `RpcSession`. */
function incoming(frame, limit = DEFAULT_LIMITS.maxMessageSize, scalars = true, duplex = false, writesOnly = false) {
	if (typeof frame === "string") {
		if (frame.length > limit) throw new RangeError("Cap'n Web text frame exceeds the limit");
		return JSON.parse(frame);
	}
	if (frame.byteLength > limit) throw new RangeError("Cap'n Web binary reply exceeds the limit");
	if (frame.byteLength < headerSize) throw new TypeError("Short Cap'n Web binary reply header");
	const view = new DataView(frame), tag = view.getUint8(0), id = view.getInt32(1, true);
	if (duplex && tag === bytesWrite || writesOnly && tag === bytesCall) return [tag === bytesCall ? "push" : "stream", [
		"pipeline",
		id,
		["write"],
		[["bytes", new Uint8Array(frame, headerSize)]]
	]];
	if (writesOnly) throw new TypeError("Expected a binary write");
	if (tag === bytesReply) return [
		"resolve",
		id,
		["bytes", duplex ? new Uint8Array(frame, headerSize) : new Uint8Array(frame.slice(headerSize))]
	];
	if (!scalars) throw new TypeError("Expected a tag-1 byte reply");
	if (tag === resolve32 && frame.byteLength === 9) return [
		"resolve",
		id,
		view.getInt32(5, true)
	];
	if (tag === resolve53 && frame.byteLength === 13) {
		const value = Number(view.getBigInt64(5, true));
		if (safe(value) && !i32(value)) return [
			"resolve",
			id,
			value
		];
	}
	throw new TypeError("Invalid scalar reply");
}
//#endregion
//#region src/inbox.ts
function utf8Length(text) {
	if (typeof Buffer !== "undefined") return Buffer.byteLength(text);
	return new TextEncoder().encode(text).byteLength;
}
function lengthOf(frame) {
	return typeof frame === "string" ? utf8Length(frame) : frame.byteLength;
}
/** Common single-reader FIFO. A peer close drains its prefix. A local abort discards it. */
var Inbox = class {
	backlog;
	#name;
	#pending;
	#queue = [];
	#bytes = 0;
	error;
	constructor(name, backlog) {
		this.#name = name;
		if (backlog) {
			if (![backlog.frames, backlog.bytes].every((n) => Number.isSafeInteger(n) && n > 0)) throw new RangeError(`Invalid ${name} backlog`);
			this.backlog = { ...backlog };
		}
	}
	/** Structured-clone messages are allowed only on an unbounded native message port. */
	push(message) {
		if (this.error !== void 0) return;
		if (this.#pending) {
			const { resolve } = this.#pending;
			this.#pending = void 0;
			resolve(message);
			return;
		}
		if (this.backlog) {
			this.#bytes += lengthOf(message);
			if (this.#queue.length >= this.backlog.frames || this.#bytes > this.backlog.bytes) throw new RangeError(`${this.#name} receive backlog exceeded`);
		}
		this.#queue.push(message);
	}
	receive(decode) {
		return new Promise((resolve, reject) => {
			if (this.#queue.length) {
				const frame = this.#queue.shift();
				if (this.backlog) this.#bytes -= lengthOf(frame);
				resolve(decode ? decode(frame) : frame);
			} else if (this.error !== void 0) reject(this.error);
			else if (this.#pending) reject(/* @__PURE__ */ new Error(`Concurrent ${this.#name} receive`));
			else this.#pending = {
				resolve: decode ? (frame) => {
					try {
						resolve(decode(frame));
					} catch (err) {
						reject(err);
					}
				} : resolve,
				reject
			};
		});
	}
	close(reason, discard = false) {
		if (discard) {
			this.#queue.length = 0;
			this.#bytes = 0;
		}
		this.error ??= reason ?? /* @__PURE__ */ new Error(`${this.#name} aborted`);
		this.#pending?.reject(this.error);
		this.#pending = void 0;
	}
};
//#endregion
//#region src/messageport-transport.ts
/** Native structured clone by default. The device adapter requests bounded text/byte frames. */
var MessagePortTransport = class {
	encodingLevel = "structuredClonable";
	#port;
	#inbox;
	constructor(port, backlog) {
		this.#port = port;
		this.#inbox = new Inbox("MessagePort", backlog);
		const closed = () => this.#inbox.close(/* @__PURE__ */ new Error("Peer closed MessagePort connection."));
		port.addEventListener("message", ({ data }) => {
			if (this.#inbox.error !== void 0) return;
			if (data === null) {
				closed();
				this.#port.close();
			} else if (backlog && typeof data !== "string" && !(data instanceof ArrayBuffer)) this.abort(/* @__PURE__ */ new TypeError("Expected a device frame from MessagePort."));
			else try {
				this.#inbox.push(data);
			} catch (err) {
				this.abort(err);
			}
		});
		port.addEventListener("messageerror", () => this.abort(/* @__PURE__ */ new Error("MessagePort message error.")));
		port.addEventListener("close", closed);
		port.start();
	}
	send(message) {
		if (this.#inbox.error !== void 0) throw this.#inbox.error;
		this.#port.postMessage(message);
	}
	receive(decode) {
		return decode ? this.#inbox.receive(decode) : this.#inbox.receive();
	}
	abort(reason) {
		this.#inbox.close(reason, true);
		try {
			this.#port.postMessage(null);
		} catch {}
		this.#port.close();
	}
};
/**
* Generic WebSocket transport. Default `T = string` is backward-compatible and satisfies
* `RpcTransport`. Use `T = ArrayBuffer` as a building block for binary transports.
*/
var WebSocketTransport = class {
	#inbox;
	#webSocket;
	#sendQueue;
	#pendingBytes = 0;
	constructor(webSocket, backlog) {
		this.#inbox = new Inbox("WebSocket", backlog);
		this.#webSocket = webSocket;
		webSocket.binaryType = "arraybuffer";
		if (webSocket.readyState === WebSocket.CONNECTING) {
			this.#sendQueue = [];
			webSocket.addEventListener("open", (event) => {
				if (this.#inbox.error !== void 0) return;
				try {
					for (let message of this.#sendQueue) webSocket.send(message);
				} catch (err) {
					this.#receivedError(err);
				}
				this.#sendQueue = void 0;
				this.#pendingBytes = 0;
			});
		}
		webSocket.addEventListener("message", (event) => {
			if (typeof event.data === "string" || event.data instanceof ArrayBuffer) try {
				this.#inbox.push(event.data);
			} catch (err) {
				this.abort(err);
			}
			else this.#receivedError(/* @__PURE__ */ new TypeError("Received unexpected message type from WebSocket."));
		});
		webSocket.addEventListener("close", (event) => {
			this.#receivedError(/* @__PURE__ */ new Error(`Peer closed WebSocket: ${event.code} ${event.reason}`));
		});
		webSocket.addEventListener("error", (event) => {
			this.#receivedError(/* @__PURE__ */ new Error(`WebSocket connection failed.`));
		});
	}
	send(message) {
		if (this.#inbox.error !== void 0) throw this.#inbox.error;
		if (this.#sendQueue === void 0) this.#webSocket.send(message);
		else {
			if (this.#inbox.backlog) {
				this.#pendingBytes += lengthOf(message);
				if (this.#sendQueue.length >= this.#inbox.backlog.frames || this.#pendingBytes > this.#inbox.backlog.bytes) {
					const err = /* @__PURE__ */ new RangeError("WebSocket pre-open backlog exceeded");
					this.abort(err);
					throw err;
				}
			}
			this.#sendQueue.push(message);
		}
	}
	receive(decode) {
		return decode ? this.#inbox.receive(decode) : this.#inbox.receive();
	}
	abort(reason) {
		let message;
		if (reason instanceof Error) message = reason.message;
		else message = `${reason}`;
		let reasonBytes = new TextEncoder().encode(message);
		if (reasonBytes.length > 123) message = new TextDecoder().decode(reasonBytes.subarray(0, 123), { stream: true });
		this.#receivedError(reason, true);
		this.#webSocket.close(3e3, message);
	}
	#receivedError(reason, discard = false) {
		this.#sendQueue = void 0;
		this.#pendingBytes = 0;
		this.#inbox.close(reason, discard);
	}
};
//#endregion
//#region src/device-transport.ts
/** Symmetric JS peers encode write(bytes) calls and streams. Control stays JSON.
* This is separate from the directional scalar profiles offered by devices. */
const binaryWritesProtocol = "capnweb.writes.v1";
const jsonProtocol = "capnweb.json.v1";
const byteReplyProtocol = "capnweb.bytes.client-tx.v1";
const scalarProtocol = "capnweb.scalar.client.v1";
const scalarWritesProtocol = "capnweb.scalar.client.v2";
const scalarDuplexProtocol = "capnweb.scalar.client.v3";
/** v3 plus ordinary write(bytes) calls with explicit pull and release. */
const byteCallsProtocol = "capnweb.scalar.client.v4";
const allMethods = () => true;
const binaryProtocols = [
	byteCallsProtocol,
	scalarDuplexProtocol,
	scalarWritesProtocol,
	scalarProtocol,
	byteReplyProtocol
];
/** Device offers put JSON first for servers that echo the first subprotocol. */
const deviceWebSocketProtocols = [jsonProtocol, ...binaryProtocols];
/** Use on a device endpoint's upgrade to select a protocol that the device offered. */
function selectDeviceWebSocketProtocol(offered) {
	for (const protocol of binaryProtocols) if (offered.has(protocol)) return protocol;
	return offered.has("capnweb.json.v1") && "capnweb.json.v1";
}
/** Use a dedicated port for complete device frames. Both ends must agree on the profile. */
function deviceMessagePortTransport(port, selected, options = {}) {
	return deviceTransport((backlog) => new MessagePortTransport(port, backlog), selected, options);
}
/** Wrap the service end of an upgraded device WebSocket using the protocol actually selected. */
function deviceWebSocketTransport(socket, selected, options = {}) {
	return deviceTransport((backlog) => new WebSocketTransport(socket, backlog), selected, options);
}
function deviceTransport(open, selected, options) {
	const writesOnly = selected === binaryWritesProtocol;
	const byteCalls = writesOnly || selected === "capnweb.scalar.client.v4";
	const duplex = byteCalls || selected === "capnweb.scalar.client.v3";
	const rawWrites = duplex || selected === "capnweb.scalar.client.v2";
	const scalars = rawWrites || selected === "capnweb.scalar.client.v1";
	const json = !scalars && selected !== "capnweb.bytes.client-tx.v1";
	const limit = options.maxMessageSize ?? DEFAULT_LIMITS.maxMessageSize;
	if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid frame size limit");
	const wire = open({
		frames: options.maxQueuedFrames ?? 128,
		bytes: options.maxQueuedBytes ?? DEFAULT_LIMITS.maxMessageSize
	});
	if (json) {
		function checkSize(frame) {
			if (typeof frame !== "string") throw new TypeError("Expected a Cap'n Web text frame");
			if (frame.length > limit) throw new RangeError("Cap'n Web text frame exceeds the limit");
			return frame;
		}
		return {
			send(message) {
				wire.send(message);
			},
			receive() {
				return wire.receive(checkSize);
			},
			abort(reason) {
				wire.abort(reason);
			}
		};
	}
	const allow = writesOnly ? null : options.scalarMethod ?? allMethods;
	const decode = (frame) => incoming(frame, limit, scalars, duplex, writesOnly);
	return {
		encodingLevel: rawWrites ? "jsonCompatibleWithBytes" : "jsonCompatible",
		send(message) {
			const frame = scalars ? outgoing(message, allow, rawWrites, byteCalls) : JSON.stringify(message);
			wire.send(frame);
			return typeof frame === "string" ? utf8Length(frame) : frame.byteLength;
		},
		receive() {
			return wire.receive(decode);
		},
		abort(reason) {
			wire.abort(reason);
		}
	};
}
//#endregion
export { binaryWritesProtocol, byteCallsProtocol, byteReplyProtocol, deviceMessagePortTransport, deviceWebSocketProtocols, deviceWebSocketTransport, jsonProtocol, scalarDuplexProtocol, scalarProtocol, scalarWritesProtocol, selectDeviceWebSocketProtocol };
