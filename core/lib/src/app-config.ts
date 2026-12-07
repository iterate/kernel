import { z } from "zod";

export type ConfigPrefix = { prefix: string };

export function parseAppConfigVars<Schema extends z.ZodTypeAny>(
  env: object,
  schema: Schema,
  config: ConfigPrefix,
): z.output<Schema> {
  return parseAppConfig(appConfigInputOf(env, config), schema, config);
}

export function appConfigInputOf(env: object, { prefix }: ConfigPrefix): Record<string, unknown> {
  const configEnv: Record<string, string> = {};
  let boundObject: PlainObject | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (!(key === prefix || key.startsWith(`${prefix}__`))) continue;
    if (key === prefix && isPlainObject(value)) boundObject = value;
    if (typeof value !== "string" || !value.trim()) continue;
    configEnv[key] = value;
  }
  return deepMerge(
    boundObject || objectOf(configEnv[prefix], prefix),
    overridesOf(configEnv, prefix),
  );
}

export function parseAppConfig<Schema extends z.ZodTypeAny>(
  raw: unknown,
  schema: Schema,
  { prefix }: ConfigPrefix,
): z.output<Schema> {
  try {
    warnUnknownKeys(raw, schema, [], prefix);
    return schema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]!;
      throw new Error(`${fieldNameOf(issue.path, { prefix })}: ${issue.message}`);
    }
    throw error;
  }
}

export function fieldNameOf(path: readonly PropertyKey[], { prefix }: ConfigPrefix): string {
  return `${prefix} ${path.map(String).join(".")} (${configVarNameOf(path, { prefix })})`;
}

export function configVarNameOf(path: readonly PropertyKey[], { prefix }: ConfigPrefix): string {
  return [
    prefix,
    ...path.map((segment) =>
      String(segment)
        .replace(/([A-Z])/g, "_$1")
        .toUpperCase(),
    ),
  ].join("__");
}

function warnUnknownKeys(raw: unknown, schema: z.ZodTypeAny, path: string[], prefix: string): void {
  for (const unknownPath of unknownKeysOf(raw, schema, path))
    console.warn(
      `${fieldNameOf(unknownPath, { prefix })}: not in the schema, ignored — remove it, or add it to the schema`,
    );
}

export function unknownKeysOf(raw: unknown, schema: z.ZodTypeAny, path: string[] = []): string[][] {
  let current = schema;
  while (
    current instanceof z.ZodDefault ||
    current instanceof z.ZodPrefault ||
    current instanceof z.ZodOptional
  )
    current = current.unwrap() as z.ZodTypeAny;
  if (current instanceof z.ZodArray && Array.isArray(raw)) {
    const element = current.element as z.ZodTypeAny;
    return raw.flatMap((item, index) => unknownKeysOf(item, element, [...path, String(index)]));
  }
  const object = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!object.success || !(current instanceof z.ZodObject)) return [];
  const shape = current.shape;
  return Object.entries(object.data).flatMap(([key, value]) => {
    const child = shape[key] as z.ZodTypeAny | undefined;
    return child ? unknownKeysOf(value, child, [...path, key]) : [[...path, key]];
  });
}

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function objectOf(value: string | undefined, prefix: string): PlainObject {
  if (!value?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${prefix} must be valid JSON`, { cause: error });
  }
  if (!isPlainObject(parsed)) throw new Error(`${prefix} must be a JSON object`);
  return parsed;
}

function overridesOf(configEnv: Record<string, string>, prefix: string): PlainObject {
  const overrides: PlainObject = {};
  const depth = (key: string) => key.split("__").length;
  const entries = Object.entries(configEnv).sort(([a], [b]) => depth(a) - depth(b));
  for (const [key, value] of entries) {
    if (!key.startsWith(`${prefix}__`)) continue;
    const path = key
      .slice(`${prefix}__`.length)
      .split("__")
      .map((segment) =>
        segment
          .toLowerCase()
          .split("_")
          .filter(Boolean)
          .map((word, index) => (index === 0 ? word : word[0]!.toUpperCase() + word.slice(1)))
          .join(""),
      )
      .filter(Boolean);
    const last = path.pop();
    if (!last) continue;
    let target = overrides;
    for (const segment of path) {
      const existing = target[segment];
      const next: PlainObject = isPlainObject(existing) ? existing : {};
      target[segment] = next;
      target = next;
    }
    target[last] = overrideValueOf(value);
  }
  return overrides;
}

function overrideValueOf(value: string): unknown {
  const trimmed = value.trim();
  const looksLikeJson =
    ["true", "false", "null"].includes(trimmed) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'));
  if (!looksLikeJson) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function deepMerge(base: PlainObject, overrides: PlainObject): PlainObject {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const existing = merged[key];
    merged[key] = isPlainObject(value)
      ? deepMerge(isPlainObject(existing) ? existing : {}, value)
      : value;
  }
  return merged;
}

export class Redacted<T> {
  #value: T;
  constructor(value: T) {
    this.#value = value;
  }
  exposeSecret(): T {
    return this.#value;
  }
  toString(): string {
    return "REDACTED";
  }
  toJSON(): string {
    return "REDACTED";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "REDACTED";
  }
}

export function redacted<Schema extends z.ZodTypeAny>(schema: Schema) {
  return schema.transform((value): Redacted<z.output<Schema>> => new Redacted(value));
}
