import type { EgressGatewayEnv } from "iterate/lib";
import type { AuthService } from "iterate/workers";
import type { ActsGate } from "./acts-gate.ts";
import type { ApprovalsIndex } from "./approvals-index.ts";
import { secretsConfigOf } from "./config.ts";
import type { SecretDurableObject } from "./secret/durable-object.ts";

declare global {
  namespace Cloudflare {
    interface Env extends EgressGatewayEnv {
      ITERATE: string;
      ITERATE__AT_REST_KEY: string;
      ITERATE__CLOUDFLARE_REALTIME: string;
      SECRET: DurableObjectNamespace<SecretDurableObject>;
      LOADER: WorkerLoader;
      APPROVALS: DurableObjectNamespace<ApprovalsIndex>;
      ACTS: DurableObjectNamespace<ActsGate>;
      AUTH: Pick<AuthService, "verify" | "sign">;
    }
  }
}

export type Env = Cloudflare.Env;

export const configOf = (env: Env) => secretsConfigOf(env);
