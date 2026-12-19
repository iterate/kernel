// Only these local declarations may be included in the computer’s public health reply.
import * as v from "iterate/validation";

const LightProfile = v.strictObject({
  kind: v.picklist(["mono-green", "backlight", "ring"]),
  color: v.boolean(),
  mask: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(0xffffffff)),
});
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(0xffffffff));
const names = v.pipe(v.array(v.pipe(v.string(), v.maxLength(80))), v.maxLength(32));

export const limits = v.object({
  lights: v.optional(LightProfile),
  audio: v.optional(
    v.object({
      format: v.literal("pcm_s16le"),
      rate: v.literal(48000),
      channels: v.literal(1),
      maxBytes: count,
    }),
  ),
  ble: v.optional(
    v.object({ pairing: v.picklist(["catalog", "unavailable"]), approval: v.literal("system") }),
  ),
  wifi: v.optional(
    v.object({
      pairing: v.literal("hotspot"),
      transports: v.array(v.picklist(["http", "tcp", "udp"])),
      encodings: v.array(v.picklist(["json", "form"])),
    }),
  ),
  setup: v.optional(
    v.object({
      open: v.literal(true),
      foreground: v.literal(true),
      gadgetWiFi: v.boolean(),
      bluetooth: v.optional(v.literal("catalog")),
      sessionSeconds: count,
    }),
  ),
  fetch: v.optional(v.object({ maxBytes: count })),
  tcp: v.optional(v.object({ maxBytes: count, tls: v.boolean() })),
  udp: v.optional(v.object({ maxBytes: count, maxSockets: count })),
  http: v.optional(
    v.object({
      fetch: v.literal(true),
      bonjour: v.optional(names),
      methods: v.array(v.picklist(["GET", "POST"])),
      maxBytes: count,
      maxResponseBytes: count,
      framed: v.optional(v.literal(true)),
    }),
  ),
});

export const gadgetPorts = [
  "lights",
  "screen",
  "setup",
  "ble",
  "wifi",
  "audio",
  "fetch",
  "tcp",
  "udp",
  "http",
  "diagnostics",
  "reading",
  "capture",
] as const;
