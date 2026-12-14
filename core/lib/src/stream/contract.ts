import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { StreamEvent, StreamEventInput } from "./processor.ts";

export type ProcessorContract<State = unknown> = {
  slug: string;
  version: string;
  description?: string;
  consumes: readonly string[];
  emits: readonly string[];
  initialState: () => State;
  payloadSchemaFor?: (type: string) => StandardSchemaV1 | undefined;
  eventDefinitionFor?: (type: string) => EventDefinition | undefined;
};

export type EventDefinition = { description: string; payloadSchema: StandardSchemaV1; ephemeral?: true };
export type EventCatalog = Record<string, EventDefinition>;

type DepCatalog<Dep> = Dep extends { events: infer Events extends EventCatalog } ? Events : never;
type DefinitionForType<
  Events extends EventCatalog,
  Deps extends readonly unknown[],
  Type extends string,
> = Type extends keyof Events
  ? Events[Type]
  : Deps[number] extends infer Dep
    ? Dep extends unknown
      ? Type extends keyof DepCatalog<Dep>
        ? DepCatalog<Dep>[Type]
        : never
      : never
    : never;

type EventForType<
  Events extends EventCatalog,
  Deps extends readonly unknown[],
  Type extends string,
> = Type extends unknown
  ? DefinitionForType<Events, Deps, Type> extends { payloadSchema: infer Schema extends StandardSchemaV1 }
    ? Omit<StreamEvent, "payload"> & { type: Type; payload: StandardSchemaV1.InferOutput<Schema> }
    : never
  : never;

type EventForTypes<
  Events extends EventCatalog,
  Deps extends readonly unknown[],
  Types extends readonly string[],
> = "*" extends Types[number] ? StreamEvent : EventForType<Events, Deps, Types[number]>;

type DepsOf<Contract> = Contract extends { processorDeps: infer Deps extends readonly unknown[] }
  ? Deps
  : readonly [];

export type ProcessorState<Contract> = Contract extends {
  stateSchema: infer Schema extends StandardSchemaV1;
}
  ? StandardSchemaV1.InferOutput<Schema>
  : never;

export type ConsumedEvent<Contract> = Contract extends {
  events: infer Events extends EventCatalog;
  consumes: infer Consumes extends readonly string[];
}
  ? EventForTypes<Events, DepsOf<Contract>, Consumes>
  : never;

type EventInputForType<
  Events extends EventCatalog,
  Deps extends readonly unknown[],
  Type extends string,
> = Type extends unknown
  ? [DefinitionForType<Events, Deps, Type>] extends [never]
    ? StreamEventInput
    : DefinitionForType<Events, Deps, Type> extends {
          payloadSchema: infer Schema extends StandardSchemaV1;
        }
      ? {
          type: Type;
          payload: StandardSchemaV1.InferInput<Schema>;
          idempotencyKey?: string;
          metadata?: Record<string, unknown>;
        } & (DefinitionForType<Events, Deps, Type> extends { ephemeral: true }
          ? { ephemeral: true }
          : { ephemeral?: never })
      : never
  : never;

export type EmittedEventInput<Contract> = Contract extends {
  events: infer Events extends EventCatalog;
  emits: infer Emits extends readonly string[];
}
  ? string[] extends Emits
    ? StreamEventInput
    : Emits extends readonly []
      ? StreamEventInput
      : EventInputForType<Events, DepsOf<Contract>, Emits[number]>
  : StreamEventInput;

export type EventInput<Contract> = Contract extends { events: infer Events extends EventCatalog }
  ? {
      [Type in keyof Events & string]: {
        type: Type;
        payload: StandardSchemaV1.InferInput<Events[Type]["payloadSchema"]>;
        idempotencyKey?: string;
        metadata?: Record<string, unknown>;
      } & (Events[Type] extends { ephemeral: true } ? { ephemeral: true } : { ephemeral?: never });
    }[keyof Events & string]
  : never;

export type DefinedProcessorContract<
  StateSchema extends StandardSchemaV1,
  Events extends EventCatalog,
  Consumes extends readonly string[],
  Deps extends readonly unknown[],
  Emits extends readonly string[] = readonly string[],
> = ProcessorContract<StandardSchemaV1.InferOutput<StateSchema>> & {
  payloadSchemaFor(type: string): StandardSchemaV1 | undefined;
  eventDefinitionFor(type: string): EventDefinition | undefined;
  stateSchema: StateSchema;
  events: Events;
  consumes: Consumes;
  emits: Emits;
  processorDeps: Deps;
};

export function defineProcessorContract<
  const StateSchema extends StandardSchemaV1,
  const Events extends EventCatalog = Record<string, never>,
  const Consumes extends readonly string[] = readonly string[],
  const Deps extends readonly { events: EventCatalog }[] = readonly [],
  const Emits extends readonly string[] = readonly string[],
>(contract: {
  slug: string;
  version: string;
  description: string;
  stateSchema: StateSchema;
  events?: Events;
  processorDeps?: Deps;
  consumes: Consumes;
  emits: Emits;
}): DefinedProcessorContract<StateSchema, Events, Consumes, Deps, Emits> {
  const initialState = () => {
    const initial = validate(contract.stateSchema, {});
    if (initial.issues)
      throw new Error(`contract "${contract.slug}": stateSchema must parse {} (default every field)`);
    return initial.value as StandardSchemaV1.InferOutput<StateSchema>;
  };
  initialState();
  const events = (contract.events ?? {}) as Events;
  const processorDeps = (contract.processorDeps ?? []) as Deps;
  const depEventTypes = new Set<string>();
  for (const dep of processorDeps)
    for (const type of Object.keys(dep.events)) {
      if (type in events)
        throw new Error(`contract "${contract.slug}": event "${type}" is already owned by a dep`);
      if (depEventTypes.has(type))
        throw new Error(`contract "${contract.slug}": event "${type}" is declared by two deps`);
      depEventTypes.add(type);
    }
  const eventDefinitionFor = (type: string): EventDefinition | undefined =>
    events[type] ?? processorDeps.map((dep) => dep.events[type]).find(Boolean);
  return {
    slug: contract.slug,
    version: contract.version,
    description: contract.description,
    consumes: contract.consumes,
    emits: contract.emits,
    stateSchema: contract.stateSchema,
    events,
    processorDeps,
    initialState,
    payloadSchemaFor: (type: string) => eventDefinitionFor(type)?.payloadSchema,
    eventDefinitionFor,
  };
}

// A reducer is synchronous. Its validator must complete before we advance the cursor.
export function validate(schema: StandardSchemaV1, value: unknown) {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("Processors need synchronous schemas");
  return result;
}
