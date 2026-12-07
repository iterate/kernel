import { assertSecretPath } from "iterate/secret-placeholder";
import { GATE } from "./acts-gate.ts";
import type { Env } from "./env.ts";

export const secretObject = (env: Env, path: string) =>
  env.SECRET.getByName(assertSecretPath(path));

export const actsGate = (env: Env) => env.ACTS.getByName(GATE);
