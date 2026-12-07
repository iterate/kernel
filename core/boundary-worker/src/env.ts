import type { EgressGatewayEnv } from "iterate/lib";
import type {
  AuthService,
  EgressGatewayProviders,
  MindTarget,
  SecretsService,
  TelemetryService,
} from "iterate/workers";
import type { MindTransport } from "./http.ts";

// Typed by iterate/workers interfaces rather than `Service<…>`, whose `Stub` turns `unknown` into `never`.
export type DoorEnv = EgressGatewayEnv & {
  ITERATE: string;
  AUTH: AuthService;
  SECRETS: SecretsService;
  SECRET_USE: Fetcher;
  EGRESS_GATEWAY_PROVIDERS?: EgressGatewayProviders;
  SEND_EMAIL: SendEmail;
  MAIL_FORWARD_TO?: string;
  TELEMETRY: TelemetryService;
};

export type Env = DoorEnv & {
  MIND?: MindTarget;
  PROVIDED_MIND?: {
    getByName(
      name: string,
    ): Omit<MindTransport, "link"> & Required<Pick<MindTransport, "appendOrKeep" | "linked">>;
  };
};
