import "./itx-host.ts";
import type { Env } from "./env.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";
export { LoadedWorkerTail } from "./context/loaded-tail.ts";
export { MindFacet } from "./mind/durable-object.ts";
export { ModuleResolution } from "./mind/resolution.ts";
export { RepoFacet } from "./repo/durable-object.ts";
export { Mind } from "./rpc.ts";
export { SandboxContainer } from "./sandbox/container.ts";
export { SandboxEgress } from "./sandbox/egress.ts";

export default {
  fetch: () => new Response("Not found", { status: 404 }),
} satisfies ExportedHandler<Env>;
