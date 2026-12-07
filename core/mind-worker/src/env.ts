import type { IterateContextDurableObject } from "core-itx";
import type { Door } from "iterate/workers";
import type { ArtifactsNamespace } from "./context/cf-artifacts.ts";
import type { SandboxContainer } from "./sandbox/container.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      ITERATE: string;
      ITERATE__SIGNING_KEY: string;
      DOOR: Door;
      CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
      CF_VERSION_METADATA: WorkerVersionMetadata;
      LOADER: WorkerLoader;
      MIND_KV: KVNamespace;
      AI: Ai;
      ARTIFACTS: ArtifactsNamespace;
      FILES: R2Bucket;
      TELEMETRY_METRICS: AnalyticsEngineDataset;
      SANDBOX_CONTAINER: DurableObjectNamespace<SandboxContainer>;
      BROWSER: BrowserRun;
      IMAGES: ImagesBinding;
    }
    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
    }
  }
}

export type Env = Cloudflare.Env;
