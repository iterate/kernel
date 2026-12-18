// @ts-ignore -- without Node's types the import has none; it is typed where it is constructed
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import type { StreamEvent } from "../stream/processor.ts";

export type OnBehalfOf = NonNullable<StreamEvent["source"]["onBehalfOf"]> & { member?: true; registration?: string };

export const walkCaller = new (NodeAsyncLocalStorage as new <T>() => {
  run<R>(store: T, code: () => R): R;
  getStore(): T | undefined;
})<{ callerPath: string | undefined; onBehalfOf: OnBehalfOf | undefined }>();

export const currentCallerPath = (): string | undefined => walkCaller.getStore()?.callerPath;

export const currentOnBehalfOf = (): OnBehalfOf | undefined => walkCaller.getStore()?.onBehalfOf;
