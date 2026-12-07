import { mindConfigOf } from "iterate/mind-config";

const parsed = new WeakMap<object, ReturnType<typeof mindConfigOf<{}>>>();

export function boundaryConfigOf(env: object) {
  const config = parsed.get(env) || mindConfigOf(env, {});
  parsed.set(env, config);
  return config;
}
