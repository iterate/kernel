import { exports } from "cloudflare:workers";
import { DurableObjectNameCodec, type ItxHostRootContext } from "core-itx";
import { requestWithOwnedBody } from "core-itx/request-body";
import type { ContainerRootApi } from "iterate/api";
import * as v from "valibot";
import { SANDBOX_PORT_HEADER, type SandboxContainer } from "./container.ts";

const SandboxInstance = v.union([
  v.picklist(["lite", "standard-1", "standard-2", "standard-3", "standard-4"]),
  v.object({
    vcpu: v.pipe(v.number(), v.finite(), v.gtValue(0)),
    memoryMib: v.pipe(v.number(), v.finite(), v.gtValue(0)),
    diskMb: v.pipe(v.number(), v.finite(), v.gtValue(0)),
  }),
]);

export const CONTAINER_ROOT_DESCRIPTION =
  "A Linux container scoped to the calling context: `container.start(options?)` · `stop(reason?)` · `destroy(reason?)` · `erase()` · `exec(argv, options?)` · `invoke(steps)` · `snapshotContainer(options?)` · `defaults(env)` · `imageOf(name?)` · `usedAt()` · `portOpen(port)` · `getTcpPort(port).fetch(request)`.";

const Port = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(65535));
const StartOptions = v.strictObject({
  image: v.optional(v.pipe(v.string(), v.minLength(1))),
  containerSnapshot: v.optional(v.object({ id: v.pipe(v.string(), v.minLength(1)) })),
  entrypoint: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
  env: v.optional(v.record(v.string(), v.string())),
  instance: v.optional(SandboxInstance),
  labels: v.optional(v.record(v.string(), v.string())),
  callbackFacet: v.optional(v.pipe(v.string(), v.minLength(1))),
});
const ExecOptions = v.object({
  cwd: v.optional(v.pipe(v.string(), v.minLength(1))),
  env: v.optional(v.record(v.string(), v.string())),
  user: v.optional(v.pipe(v.string(), v.minLength(1))),
  stdin: v.optional(v.union([v.string(), v.instance(Uint8Array)])),
  timeoutMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
});
const Command = v.pipe(v.array(v.string()), v.minLength(1));
const Steps = v.array(v.union([v.string(), v.tupleWithRest([v.string()], v.unknown())]));
const SnapshotOptions = v.object({ name: v.optional(v.pipe(v.string(), v.minLength(1))) });
const EnvRecord = v.record(v.string(), v.string());
const RequestValue = v.custom<Request>((value) => value instanceof Request);
const textEncoder = new TextEncoder();

function containerStubAt(path: string): DurableObjectStub<SandboxContainer> {
  const { SandboxContainer } = exports as unknown as {
    SandboxContainer: DurableObjectNamespace<SandboxContainer>;
  };
  return SandboxContainer.getByName(DurableObjectNameCodec.stringify(path));
}

export function containerRoot(scope: ItxHostRootContext): ContainerRootApi {
  const stub = () => containerStubAt(scope.path);
  return {
    start: (options) => stub().begin(v.parse(StartOptions, options ?? {})),
    stop: (reason) => stub().destroy(reason === undefined ? undefined : v.parse(v.string(), reason)),
    destroy: (reason) => stub().destroy(reason === undefined ? undefined : v.parse(v.string(), reason)),
    erase: () => stub().erase(),
    exec: (command, options) => {
      const argv = v.parse(Command, command);
      const { stdin, ...rest } = v.parse(ExecOptions, options ?? {});
      return stub().exec(argv, {
        ...rest,
        stdin: stdin ? (typeof stdin === "string" ? textEncoder.encode(stdin) : stdin) : undefined,
      });
    },
    invoke: (steps) =>
      (stub() as unknown as { invoke(steps: unknown): Promise<unknown> }).invoke(v.parse(Steps, steps)),
    snapshotContainer: (options) => stub().snapshotContainer(v.parse(SnapshotOptions, options ?? {})),
    defaults: (env) => stub().defaults(v.parse(EnvRecord, env)),
    imageOf: (name) =>
      stub().imageOf(name === undefined ? undefined : v.parse(v.pipe(v.string(), v.minLength(1)), name)),
    usedAt: () => stub().usedAt(),
    portOpen: (port) => stub().portOpen(v.parse(Port, port)),
    getTcpPort: (port) => {
      const targetPort = v.parse(Port, port);
      return {
        fetch: (request: Request) => {
          const parsed = v.parse(RequestValue, request);
          const headers = new Headers(parsed.headers);
          headers.set(SANDBOX_PORT_HEADER, String(targetPort));
          const owned = requestWithOwnedBody(parsed, `port ${targetPort} of ${scope.path}`);
          return stub().fetch(new Request(owned, { headers }));
        },
      };
    },
  };
}
