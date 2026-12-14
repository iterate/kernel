import { DurableObject } from "cloudflare:workers";
import { DurableObjectNameCodec, relayedCloseCode, truncateCloseReason } from "core-itx";
import { codedError } from "iterate/lib";
import { sandboxVariablesOf } from "iterate/mind-api";
import * as v from "valibot";
import { mindWorkerConfigOf } from "../config.ts";
import { readStreamUpTo } from "../bytes.ts";
import { FailedRequestsOfARun, type SandboxRequestFailed } from "./failed-requests.ts";
import { imageToStart } from "./image.ts";

export const SANDBOX_PORT_HEADER = "x-iterate-sandbox-port";
const SANDBOX_MAX_BUSY_MS = 60 * 60_000;
const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const TRUST_INTERCEPT_CA = {
  SSL_CERT_FILE: INTERCEPT_CA,
  NODE_EXTRA_CA_CERTS: INTERCEPT_CA,
  REQUESTS_CA_BUNDLE: INTERCEPT_CA,
  CURL_CA_BUNDLE: INTERCEPT_CA,
  GIT_SSL_CAINFO: INTERCEPT_CA,
};
const NSS_DATABASE = "sql:/root/.pki/nssdb";
const SANDBOX_ENTRYPOINT = [
  "sh",
  "-c",
  `if [ -f ${INTERCEPT_CA} ] && command -v update-ca-certificates >/dev/null 2>&1; then cp ${INTERCEPT_CA} /usr/local/share/ca-certificates/ && update-ca-certificates >/dev/null 2>&1; fi; if [ -f ${INTERCEPT_CA} ] && command -v certutil >/dev/null 2>&1; then mkdir -p /root/.pki/nssdb && { [ -f /root/.pki/nssdb/cert9.db ] || certutil -d ${NSS_DATABASE} -N --empty-password; } && { certutil -d ${NSS_DATABASE} -D -n iterate-egress || true; } && certutil -d ${NSS_DATABASE} -A -t "C,," -n iterate-egress -i ${INTERCEPT_CA}; fi >/dev/null 2>&1; exec sleep infinity`,
];
const SANDBOX_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const SANDBOX_EXEC_TIMEOUT_MS = 10 * 60_000;
const INACTIVITY_BACKSTOP_MS = 2 * 60 * 60_000;
const SANDBOX_INSTANCE = "standard-1";
const STAMP_EVERY_MS = 500;
const PORT_PROBE_MS = 250;
const NO_SANDBOXES_YET =
  "this mind has no sandboxes yet: its stack was deployed with mind.containers: false, so it has no container application. Cloudflare runs Containers on Workers Paid alone: once the mind's Cloudflare account has Workers Paid, deploy the stack again without mind.containers: false";

const PLATFORM_HEADER = /^x-(itx|iterate)-/i;
const SESSION_COOKIE = /^__Host-iterate-/;

function requestToThePort(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) if (PLATFORM_HEADER.test(name)) headers.delete(name);
  const cookies = (headers.get("cookie") || "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie && !SESSION_COOKIE.test(cookie));
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  headers.set("x-forwarded-host", url.host);
  url.protocol = "http:";
  return new Request(url, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
    duplex: "half",
  } as RequestInit);
}

function headersFromThePort(answer: Headers): Headers {
  const headers = new Headers(answer);
  for (const name of [...headers.keys()]) if (PLATFORM_HEADER.test(name)) headers.delete(name);
  return headers;
}

const REACHABLE: ReadonlySet<string> = new Set([
  "running",
  "images",
  "start",
  "monitor",
  "destroy",
  "signal",
  "setInactivityTimeout",
  "snapshotContainer",
  "exec",
  "inspect",
  "stdin",
  "stdout",
  "stderr",
  "pid",
  "isPty",
  "exitCode",
  "output",
  "kill",
  "resize",
]);

export type SandboxStartOptions = {
  image?: string;
  containerSnapshot?: { id: string };
  entrypoint?: string[];
  env?: Record<string, string>;
  instance?: ContainerStartupOptions["instance"];
  labels?: Record<string, string>;
  callbackFacet?: string;
};

type SandboxExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  stdin?: Uint8Array;
  timeoutMs?: number;
};
type SandboxExecResult = { exitCode: number; stdout: Uint8Array; stderr: Uint8Array };
type Steps = (string | [string, ...unknown[]])[];

const ExecStepOptions = v.looseObject({
  stdin: v.optional(v.unknown()),
  env: v.optional(v.record(v.string(), v.string())),
});
const StartStepOptions = v.looseObject({});

async function feed(process: ExecProcess, source: ReadableStream<Uint8Array>): Promise<void> {
  watched(process);
  const writer = process.stdin!.getWriter();
  const reader = source.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.close();
  } catch {
    await reader.cancel().catch(() => undefined);
    kill(process);
  }
}

const exited = new WeakSet<ExecProcess>();
const watched = (process: ExecProcess): ExecProcess => {
  void process.exitCode.then(
    () => exited.add(process),
    () => exited.add(process),
  );
  return process;
};
const kill = (process: ExecProcess) => {
  if (!exited.has(process)) process.kill();
};

const readUpTo = (stream: ReadableStream<Uint8Array>, limit: number) =>
  readStreamUpTo(stream, limit, () => {
    throw new Error(`a command printed more than ${limit} bytes: write it to a file`);
  });

export class SandboxContainer extends DurableObject {
  #calls = new Map<number, number>();
  #nextCall = 0;
  #stampedAt = 0;
  #containerNumber = 0;
  #portsOpen = new Set<number>();
  #failedRequests = new FailedRequestsOfARun();
  #defaults: Record<string, string> = {};
  #callbackFacet: string | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running)
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_BACKSTOP_MS));
    void ctx.blockConcurrencyWhile(async () => {
      this.#defaults = (await ctx.storage.get<Record<string, string>>("env")) || {};
      this.#callbackFacet = (await ctx.storage.get<string>("callbackFacet")) || null;
    });
  }

  #forgetTheContainer(): void {
    this.#containerNumber += 1;
    this.#portsOpen.clear();
    this.#failedRequests.clear();
  }

  async callbackFacet(): Promise<string | null> {
    return this.#callbackFacet;
  }

  async firstSuchFailedRequest(failed: Omit<SandboxRequestFailed, "filter">): Promise<boolean> {
    return this.#failedRequests.first(failed);
  }

  async defaults(env: Record<string, string>): Promise<void> {
    this.#defaults = env;
    await this.ctx.storage.put("env", env);
  }

  #envOf(given?: Record<string, string>): Record<string, string> {
    return { ...TRUST_INTERCEPT_CA, ...this.#told(), ...this.#defaults, ...given };
  }

  #told(): Record<string, string> {
    const { name } = this.ctx.id;
    return name
      ? sandboxVariablesOf(
          mindWorkerConfigOf(this.env).controlPlaneHostname,
          DurableObjectNameCodec.parse(name).path,
        )
      : {};
  }

  async used(): Promise<void> {
    if (this.ctx.container?.running) await this.#touchSometimes();
  }

  get #container(): Container {
    if (!this.ctx.container) throw codedError("NO_SANDBOXES_YET", NO_SANDBOXES_YET);
    return this.ctx.container;
  }

  async #touch(): Promise<void> {
    this.#stampedAt = Date.now();
    await this.ctx.storage.put("usedAt", this.#stampedAt);
  }

  async #touchSometimes(): Promise<void> {
    if (Date.now() - this.#stampedAt > STAMP_EVERY_MS) await this.#touch();
  }

  async #use<T>(work: () => Promise<T>): Promise<T> {
    const call = this.#nextCall++;
    this.#calls.set(call, Date.now());
    await this.#touch();
    try {
      return await work();
    } finally {
      this.#calls.delete(call);
      await this.#touch();
    }
  }

  async usedAt(): Promise<number | null> {
    if (!this.ctx.container?.running) return null;
    const since = Date.now() - SANDBOX_MAX_BUSY_MS;
    if ([...this.#calls.values()].some((began) => began > since)) return Date.now();
    return (await this.ctx.storage.get<number>("usedAt")) ?? 0;
  }

  async imageOf(name?: string): Promise<string> {
    return imageToStart(this.#container.images, name);
  }

  async begin(options: SandboxStartOptions = {}): Promise<{ image?: string } | null> {
    await this.#touch();
    if (options.callbackFacet !== undefined && options.callbackFacet !== this.#callbackFacet) {
      this.#callbackFacet = options.callbackFacet;
      await this.ctx.storage.put("callbackFacet", options.callbackFacet);
    }
    const container = this.#container;
    if (container.running) {
      await container.setInactivityTimeout(INACTIVITY_BACKSTOP_MS);
      return null;
    }
    this.#forgetTheContainer();
    const began = Date.now();
    const { image, containerSnapshot, callbackFacet: _callbackFacet, ...rest } = options;
    const runs = containerSnapshot
      ? { containerSnapshot }
      : { image: imageToStart(container.images, image) };
    await this.#intercept();
    container.start({
      entrypoint: SANDBOX_ENTRYPOINT,
      ...rest,
      instance: rest.instance || SANDBOX_INSTANCE,
      env: { ...TRUST_INTERCEPT_CA, ...this.#told(), ...rest.env },
      enableInternet: false,
      ...runs,
    });
    try {
      await container.setInactivityTimeout(INACTIVITY_BACKSTOP_MS);
      await this.#untilAnswering();
    } catch (error) {
      const why = await this.#whyStopped();
      await container.destroy("start failed").catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message} (${Date.now() - began} ms after the start began; the container: ${why})`,
        { cause: error },
      );
    }
    return { image: runs.image };
  }

  async #whyStopped(): Promise<string> {
    return await Promise.race([
      this.#container.monitor().then(
        () => "exited",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("no word in 3 s"), 3_000)),
    ]);
  }

  async #intercept(): Promise<void> {
    if (!this.ctx.id.name) throw new Error("SandboxContainer: its name is the sandbox's context");
    const { SandboxEgress } = this.ctx.exports as unknown as {
      SandboxEgress: (options: { props: { iterateContextName: string } }) => Fetcher;
    };
    const egress = SandboxEgress({ props: { iterateContextName: this.ctx.id.name } });
    await this.#container.interceptAllOutboundHttp(egress);
    await this.#container.interceptOutboundHttps("*", egress);
  }

  async #untilAnswering(): Promise<void> {
    const container = this.#container;
    const deadline = Date.now() + 90_000;
    for (let lastError: unknown; ; ) {
      try {
        if ((await (await container.exec(["true"])).exitCode) === 0) return;
      } catch (error) {
        lastError = error;
      }
      if (Date.now() > deadline || !container.running)
        throw new Error(
          `the container did not come up: ${lastError instanceof Error ? lastError.message : "no answer"}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  invoke(steps: Steps): Promise<unknown> {
    const [first, then, ...more] = steps;
    const name = typeof first === "string" ? first : first?.[0];
    if (name === "getTcpPort") {
      if (!Array.isArray(first) || !Array.isArray(then) || then[0] !== "fetch" || more.length)
        throw new Error(
          'getTcpPort(port) takes one step after it: ["fetch", request] or ["fetch", url, init]',
        );
      const [, input, init] = then as [string, RequestInfo, RequestInit?];
      return this.#portFetch(Number(first[1]), new Request(input, init));
    }
    return name === "monitor" ? this.#replay(steps) : this.#use(() => this.#replay(steps));
  }

  async #replay(steps: Steps): Promise<unknown> {
    let value: unknown = this.#container;
    let pump: Promise<void> | undefined;
    let source: ReadableStream<Uint8Array> | undefined;
    for (const [index, step] of steps.entries()) {
      const [member, ...rawArgs] = typeof step === "string" ? [step] : step;
      const reachable =
        REACHABLE.has(member) ||
        (value instanceof Object &&
          [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value)) &&
          Object.hasOwn(value, member));
      if (!reachable) throw new Error(`${member} is not part of the container API`);
      const fixed = this.#fixed(index === 0, member, rawArgs);
      source ||= fixed.source;
      if (index === 0 && (member === "start" || member === "destroy")) this.#forgetTheContainer();
      if (index === 0 && member === "start") await this.#intercept();
      const target = value as Record<string, unknown>;
      const next =
        typeof step === "string"
          ? target[member]
          : (target[member] as (...args: unknown[]) => unknown)(...fixed.args);
      value = next instanceof Promise ? await next : next;
      if (source && !pump) pump = feed(value as ExecProcess, source);
    }
    if (pump) this.ctx.waitUntil(pump);
    return this.#plain(value);
  }

  #fixed(
    first: boolean,
    member: string,
    args: unknown[],
  ): { args: unknown[]; source?: ReadableStream<Uint8Array> } {
    if (first && member === "exec") {
      const { stdin, ...options } = v.parse(ExecStepOptions, args[1] ?? {});
      const given = { ...options, env: this.#envOf(options.env) };
      return stdin instanceof ReadableStream
        ? { args: [args[0], { ...given, stdin: "pipe" }], source: stdin }
        : { args: [args[0], stdin === undefined ? given : { ...given, stdin }] };
    }
    if (first && member === "start")
      return {
        args: [
          {
            instance: SANDBOX_INSTANCE,
            ...v.parse(StartStepOptions, args[0] ?? {}),
            enableInternet: false,
          },
        ],
      };
    return { args };
  }

  #plain(value: unknown): unknown {
    const named = (type: string) => value instanceof Object && value.constructor?.name === type;
    if (named("ExecProcess"))
      throw new Error(
        "exec(…) answers a process: chain .output(), .stdout, .stderr, .exitCode or .pid",
      );
    if (named("ExecOutput")) {
      const { exitCode, stdout, stderr } = value as ExecOutput;
      return { exitCode, stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr) };
    }
    if (value instanceof ReadableStream) return this.#stampedAsRead(value);
    return value;
  }

  #stampedAsRead(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    return stream.pipeThrough(
      new TransformStream({
        transform: async (chunk, controller) => {
          await this.#touchSometimes();
          controller.enqueue(chunk);
        },
      }),
    );
  }

  async portOpen(port: number): Promise<boolean> {
    if (!this.ctx.container?.running) return false;
    if (this.#portsOpen.has(port)) return true;
    const socket = this.#container.getTcpPort(port).connect(`10.0.0.1:${port}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stayedUp = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), PORT_PROBE_MS);
    });
    const ended = () => false;
    const container = this.#containerNumber;
    try {
      const open = await Promise.race([socket.closed.then(ended, ended), stayedUp]);
      if (open && container === this.#containerNumber) this.#portsOpen.add(port);
      return open;
    } finally {
      clearTimeout(timer);
      void socket.close().catch(() => undefined);
    }
  }

  async fetch(request: Request): Promise<Response> {
    return await this.#portFetch(Number(request.headers.get(SANDBOX_PORT_HEADER)), request);
  }

  async #portFetch(port: number, request: Request): Promise<Response> {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return new Response("a request to a sandbox names its port\n", { status: 400 });
    if (!this.ctx.container?.running)
      return new Response("the sandbox stopped: try again\n", {
        status: 503,
        headers: { "retry-after": "1", "cache-control": "no-store" },
      });
    let answer: Response;
    const container = this.#containerNumber;
    try {
      answer = await this.#use(() =>
        this.#container.getTcpPort(port).fetch(requestToThePort(request)),
      );
      if (container === this.#containerNumber) this.#portsOpen.add(port);
    } catch (error) {
      this.#portsOpen.delete(port);
      return new Response(
        `port ${port} of the sandbox did not answer: ${error instanceof Error ? error.message : String(error)}\n`,
        { status: 502, headers: { "cache-control": "no-store" } },
      );
    }
    if (answer.webSocket) {
      const protocol = answer.headers.get("sec-websocket-protocol");
      return new Response(null, {
        status: 101,
        webSocket: this.#heldSocket(answer.webSocket),
        headers: protocol ? { "sec-websocket-protocol": protocol } : {},
      });
    }
    return new Response(answer.body && this.#stampedAsRead(answer.body), {
      status: answer.status,
      statusText: answer.statusText,
      headers: headersFromThePort(answer.headers),
    });
  }

  #heldSocket(port: WebSocket): WebSocket {
    const { 0: visitor, 1: held } = new WebSocketPair();
    const call = this.#nextCall++;
    this.#calls.set(call, Date.now());
    const closed = () => {
      if (this.#calls.delete(call)) this.ctx.waitUntil(this.#touch());
    };
    const relay = (from: WebSocket, to: WebSocket) => {
      from.addEventListener("message", (event) => {
        if (this.#calls.has(call)) this.#calls.set(call, Date.now());
        this.ctx.waitUntil(this.#touchSometimes());
        try {
          to.send(event.data);
        } catch {
        }
      });
      const end = (code: number, reason: string) => {
        closed();
        try {
          to.close(code, reason);
        } catch {
        }
      };
      from.addEventListener("close", (event) =>
        end(relayedCloseCode(event.code), truncateCloseReason(event.reason || "")),
      );
      from.addEventListener("error", () => end(1011, "the socket failed"));
    };
    port.binaryType = "arraybuffer";
    held.binaryType = "arraybuffer";
    relay(port, held);
    relay(held, port);
    port.accept();
    held.accept();
    return visitor;
  }

  exec(command: string[], options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return this.#use(async () => {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), options.timeoutMs ?? SANDBOX_EXEC_TIMEOUT_MS);
      const process = watched(
        await this.#container.exec(command, {
          cwd: options.cwd,
          env: this.#envOf(options.env),
          user: options.user,
          stdin: options.stdin ? new Blob([options.stdin]).stream() : undefined,
          stdout: "pipe",
          stderr: "pipe",
          signal: timeout.signal,
        }),
      );
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          readUpTo(process.stdout!, SANDBOX_MAX_OUTPUT_BYTES),
          readUpTo(process.stderr!, SANDBOX_MAX_OUTPUT_BYTES),
          process.exitCode,
        ]);
        return { exitCode, stdout, stderr };
      } catch (error) {
        kill(process);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
  }

  snapshotContainer(options: ContainerSnapshotOptions = {}): Promise<ContainerSnapshot> {
    return this.#container.snapshotContainer(options);
  }

  async destroy(reason?: string): Promise<void> {
    this.#forgetTheContainer();
    if (this.ctx.container?.running) await this.ctx.container.destroy(reason);
  }

  async erase(): Promise<void> {
    this.#callbackFacet = null;
    await this.destroy("sandbox deleted");
    await this.ctx.storage.deleteAll();
  }
}
