import type { z } from "zod";
import type { StreamEvent, StreamEventInput } from "./processor.ts";

export type ProcessorContract<State = unknown> = {
  slug: string;
  version: string;
  description?: string;
  consumes: readonly string[];
  emits: readonly string[];
  initialState: () => State;
  payloadSchemaFor: (type: string) => z.ZodType | undefined;
  eventDefinitionFor: (type: string) => EventDefinition | undefined;
};

export type EventDefinition = { description: string; payloadSchema: z.ZodType; ephemeral?: true };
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
  ? DefinitionForType<Events, Deps, Type> extends { payloadSchema: infer Schema extends z.ZodType }
    ? StreamEvent & { type: Type; payload: z.output<Schema> }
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
  stateSchema: infer Schema extends z.ZodType;
}
  ? z.output<Schema>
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
          payloadSchema: infer Schema extends z.ZodType;
        }
      ? {
          type: Type;
          payload: z.input<Schema>;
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
        payload: z.input<Events[Type]["payloadSchema"]>;
        idempotencyKey?: string;
        metadata?: Record<string, unknown>;
      } & (Events[Type] extends { ephemeral: true } ? { ephemeral: true } : { ephemeral?: never });
    }[keyof Events & string]
  : never;

export type DefinedProcessorContract<
  StateSchema extends z.ZodType,
  Events extends EventCatalog,
  Consumes extends readonly string[],
  Deps extends readonly unknown[],
  Emits extends readonly string[] = readonly string[],
> = ProcessorContract<z.output<StateSchema>> & {
  stateSchema: StateSchema;
  events: Events;
  consumes: Consumes;
  emits: Emits;
  processorDeps: Deps;
};

export function defineProcessorContract<
  const StateSchema extends z.ZodType,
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
  if (!contract.stateSchema.safeParse({}).success)
    throw new Error(`contract "${contract.slug}": stateSchema must parse {} (default every field)`);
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
    initialState: () => contract.stateSchema.parse({}) as z.output<StateSchema>,
    payloadSchemaFor: (type: string) => eventDefinitionFor(type)?.payloadSchema,
    eventDefinitionFor,
  };
}
