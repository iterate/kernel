// THE MODULES A LOADED WORKER HAS from the platform: core/mind-worker/scripts/build.ts bundles
// each into the platform's modules, and ./module-resolution.ts refuses any other subpath of these
// packages. A config's file may import these and its own relative files, nothing else of them.

/** One zod per isolate, so a schema made by user code is the schema the SDK checks. */
export const PLATFORM_ENTRIES = [
  "iterate/sdk",
  "iterate/stream/processor",
  "iterate/stream/contract",
  "iterate/stream/run",
  "iterate/email",
  "iterate/api",
  "iterate/lib",
  "iterate/expression",
  "iterate/principal",
  "iterate/standalone-page",
  "iterate/strip-types",
  "iterate/secret-placeholder",
  "@modelcontextprotocol/client",
  "@modelcontextprotocol/client/ext/skills",
  "capnweb",
  "zod",
] as const;
