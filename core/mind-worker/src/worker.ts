import "./itx-host.ts";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

export { IterateContextDurableObject, ItxEntrypoint, RootSnapshotRelay } from "core-itx";
export { LoadedWorkerTail } from "./context/loaded-tail.ts";
export { MindFacet } from "./mind/durable-object.ts";
export { ModuleResolution } from "./mind/resolution.ts";
export { Mind } from "./rpc.ts";
export { SandboxContainer } from "./sandbox/container.ts";
export { SandboxEgress } from "./sandbox/egress.ts";

// Start the named facet's storage before the first commit without calling an app
// producer under the context's input lock. No application capabilities or state.
export class FacetStorageGuard extends DurableObject {
  ping(): void {
    void this.ctx.storage.sql.databaseSize;
  }
}

export default {
  fetch: () => new Response("Not found", { status: 404 }),
} satisfies ExportedHandler<Env>;
