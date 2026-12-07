import { exports } from "cloudflare:workers";
import { DurableObjectNameCodec, type ItxHostRootContext } from "core-itx";
import { requestWithOwnedBody } from "core-itx/request-body";
import type { ContainerRootApi } from "iterate/api";
import { z } from "zod";
import { SANDBOX_PORT_HEADER, type SandboxContainer } from "./container.ts";

const SandboxInstance = z.union([
  z.enum(["lite", "standard-1", "standard-2", "standard-3", "standard-4"]),
  z.object({
    vcpu: z.number().positive(),
    memoryMib: z.number().positive(),
    diskMb: z.number().positive(),
  }),
]);

export const CONTAINER_ROOT_DESCRIPTION =
  "A Linux container scoped to the calling context: `container.start(options?)` · `stop(reason?)` · `destroy(reason?)` · `erase()` · `exec(argv, options?)` · `invoke(steps)` · `snapshotContainer(options?)` · `defaults(env)` · `imageOf(name?)` · `usedAt()` · `portOpen(port)` · `getTcpPort(port).fetch(request)`.";

const Port = z.number().int().min(1).max(65535);
const StartOptions = z
  .object({
    image: z.string().min(1).optional(),
    containerSnapshot: z.object({ id: z.string().min(1) }).optional(),
    entrypoint: z.array(z.string()).min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    instance: SandboxInstance.optional(),
    labels: z.record(z.string(), z.string()).optional(),
    callbackFacet: z.string().min(1).optional(),
  })
  .strict();
const ExecOptions = z.object({
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  user: z.string().min(1).optional(),
  stdin: z.union([z.string(), z.instanceof(Uint8Array)]).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
const Command = z.array(z.string()).min(1);
const Steps = z.array(z.union([z.string(), z.tuple([z.string()]).rest(z.unknown())]));
const SnapshotOptions = z.object({ name: z.string().min(1).optional() });
const EnvRecord = z.record(z.string(), z.string());
const RequestValue = z.custom<Request>((value) => value instanceof Request);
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
    start: (options) => stub().begin(StartOptions.parse(options ?? {})),
    stop: (reason) => stub().destroy(reason === undefined ? undefined : z.string().parse(reason)),
    destroy: (reason) =>
      stub().destroy(reason === undefined ? undefined : z.string().parse(reason)),
    erase: () => stub().erase(),
    exec: (command, options) => {
      const argv = Command.parse(command);
      const { stdin, ...rest } = ExecOptions.parse(options ?? {});
      return stub().exec(argv, {
        ...rest,
        stdin: stdin
          ? typeof stdin === "string"
            ? textEncoder.encode(stdin)
            : stdin
          : undefined,
      });
    },
    invoke: (steps) =>
      (stub() as unknown as { invoke(steps: unknown): Promise<unknown> }).invoke(
        Steps.parse(steps),
      ),
    snapshotContainer: (options) =>
      stub().snapshotContainer(SnapshotOptions.parse(options ?? {})),
    defaults: (env) => stub().defaults(EnvRecord.parse(env)),
    imageOf: (name) => stub().imageOf(name === undefined ? undefined : z.string().min(1).parse(name)),
    usedAt: () => stub().usedAt(),
    portOpen: (port) => stub().portOpen(Port.parse(port)),
    getTcpPort: (port) => {
      const targetPort = Port.parse(port);
      return {
        fetch: (request: Request) => {
          const parsed = RequestValue.parse(request);
          const headers = new Headers(parsed.headers);
          headers.set(SANDBOX_PORT_HEADER, String(targetPort));
          const owned = requestWithOwnedBody(parsed, `port ${targetPort} of ${scope.path}`);
          return stub().fetch(new Request(owned, { headers }));
        },
      };
    },
  };
}
