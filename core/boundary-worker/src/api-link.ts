// One authenticated /api WebSocket. Measure completed application frames
// at the boundary, where browser and native clients have the same semantics.
import { gadgetOfLend, ITX_SILENCE } from "iterate/lib";
import { metricPathIndex, type MetricPoint, type MindTarget, type TelemetryService } from "iterate/workers";

const encode = new TextEncoder();
const empty = () => ({ jsonFrames: 0, binaryFrames: 0, bytes: 0 });

type Direction = ReturnType<typeof empty>;
type Payload = string | ArrayBuffer | ArrayBufferView;

function count(to: Direction, frame: Payload) {
  if (typeof frame === "string") {
    ++to.jsonFrames;
    to.bytes += /[^\x00-\x7f]/.test(frame) ? encode.encode(frame).length : frame.length;
  } else {
    ++to.binaryFrames;
    to.bytes += frame.byteLength;
  }
}

type Ping = { pingMs: number; pingAt: number; reply: "ok" | "rpc-error" };
type Sink = {
  telemetry: Pick<TelemetryService, "writeMetrics">;
  mind?: Partial<Pick<MindTarget, "append">>;
  waitUntil?: (work: Promise<unknown>) => void;
};

export class ApiLink {
  readonly #id = crypto.randomUUID();
  #path = "/";
  #name = "";
  #start = Date.now();
  #up = empty();
  #down = empty();
  #ping?: Ping;
  #pending?: number;
  #sawInput = false;
  #lastEvent = -Infinity;
  #activity = false;
  #reporting = false;
  #warned = false;
  #open = true;

  readonly #sink: Sink;
  constructor(sink: Sink) {
    this.#sink = sink;
  }

  upload(frame: Payload) {
    this.#sawInput = true;
    count(this.#up, frame);
  }

  download(frame: Payload) {
    count(this.#down, frame);
  }

  // One socket can lend several capabilities. Keep its first gadget as
  // its name. Count the bytes just once across all of its lends.
  lent(key: string, gadget: boolean) {
    if (this.#path !== "/" || (this.#name && !gadget)) return;
    // A prefix that includes literal arguments must never leave the session.
    if (key.length > 192) return;
    const path = gadgetOfLend("/", key);
    // Root clients spell board slugs with underscores. They can label a
    // connection without qualifying as a /gadgets/live/ context.
    if (!path && (gadget || !/^itx\.clients\.[a-zA-Z]\w*$/.test(key))) return;
    this.#name = key;
    if (gadget && path) this.#path = path;
  }

  activity() {
    this.#activity = true;
  }

  async probe(ask: () => Promise<unknown>) {
    if (this.#pending !== undefined || !this.#open) return;
    const start = Date.now();
    this.#pending = start;
    this.#sawInput = false;
    try {
      await ask();
      const pingAt = Date.now();
      this.#ping = { pingMs: pingAt - start, pingAt, reply: "ok" };
    } catch {
      // Older clients can reject the method. A peer's RPC error is a
      // round trip too. A local exception or a socket close is not.
      if (this.#open && this.#sawInput) {
        const pingAt = Date.now();
        this.#ping = { pingMs: pingAt - start, pingAt, reply: "rpc-error" };
      }
    } finally {
      this.#pending = undefined;
    }
  }

  sample(closing = false) {
    if (!this.#open) return;
    if (closing) this.#open = false;
    const now = Date.now();
    const elapsedMs = now - this.#start;
    if (elapsedMs <= 0 || (!closing && elapsedMs < ITX_SILENCE.silentMs)) return false;
    if (!closing && this.#reporting) return true;
    const up = this.#up;
    const down = this.#down;
    const uploadKbps = up.bytes * 8 / elapsedMs;
    const downloadKbps = down.bytes * 8 / elapsedMs;
    const ping = this.#ping;
    const reply = ping?.reply ?? (this.#pending === undefined ? "missing" :
      now - this.#pending >= ITX_SILENCE.answerWithinMs ? "timeout" : "pending");
    const point: MetricPoint = {
      indexes: [metricPathIndex(this.#path)],
      blobs: ["api.link", this.#path, this.#name, this.#id, reply, closing ? "closed" : "open"],
      doubles: [
        ping?.pingMs ?? 0, uploadKbps, downloadKbps, elapsedMs,
        up.jsonFrames, down.jsonFrames, up.binaryFrames, down.binaryFrames, up.bytes, down.bytes,
        now, ping?.pingAt ?? 0,
      ],
    };
    this.#up = empty();
    this.#down = empty();
    this.#start = now;
    this.#ping = undefined;
    // A probe alone must never wake a sleeping context.
    const emit = !closing && this.#activity && now - this.#lastEvent >= 60_000;
    if (emit) {
      this.#lastEvent = now;
      this.#activity = false;
    }
    this.#reporting = true;
    const work = this.#publish(point, emit ? {
      connectionId: this.#id, ...(this.#name && { rpcStubKey: this.#name }),
      measuredAt: now, elapsedMs, reply, ...ping, uploadKbps, downloadKbps, up, down,
    } : undefined);
    this.#sink.waitUntil?.(work);
    return true;
  }

  async #publish(point: MetricPoint, payload?: Record<string, unknown>) {
    const { telemetry, mind } = this.#sink;
    try {
      const writes = [telemetry.writeMetrics([point])];
      if (payload && mind?.append) {
        writes.push(mind.append(this.#path, [{
          type: "events.iterate.com/itx/link-measured", ephemeral: true, payload,
        }]));
      }
      const results = await Promise.allSettled(writes);
      if (results.every((r) => r.status === "fulfilled")) {
        this.#warned = false;
        return;
      }
    } catch {
      // A binding can be gone already when the final interval closes.
    } finally {
      this.#reporting = false;
    }
    if (!this.#warned) console.warn({ event: "boundary.api-link-sample-dropped" });
    this.#warned = true;
  }
}
