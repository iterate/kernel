// One trusted, local manifest. A provider is shorthand for a supervised CLI child.
// The only credential passed to children is the path of the local daemon file.
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join } from "node:path";
import * as v from "valibot";
import { mindApiUrlOf } from "iterate/mind-api";
import { computerName } from "./computer.ts";
import { CONFIG_DIR, readSession } from "./config.ts";
import { NAME, startDaemon, type Control } from "./daemon.ts";
import { connectDaemon, DAEMON_FILE } from "./daemon-client.ts";
import { addressOf, connectMind } from "./node.ts";
import { importProvidedFile } from "./provide.ts";
import { appendLog, Job, readRotatedLog, Service, Supervisor } from "./supervisor.ts";

const HOST_PATH = join(CONFIG_DIR, "host.json");
const STATE = join(CONFIG_DIR, "host");
const label = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/));
const absolute = v.pipe(v.string(), v.check(isAbsolute, "Expected an absolute path"));
const Provider = v.strictObject({
  provide: absolute,
  name: v.pipe(v.string(), v.regex(NAME)),
  mind: v.optional(label),
  context: v.optional(v.pipe(v.string(), v.regex(/^\/\S*$/))),
  env: Service.entries.env,
});
const Manifest = v.strictObject({
  gadget: v.optional(v.pipe(v.string(), v.regex(NAME))),
  minds: v.record(
    label,
    v.strictObject({
      address: v.string(),
      configHome: v.optional(absolute),
      announceComputer: v.optional(v.boolean(), true),
      computerProvider: v.optional(absolute),
    }),
  ),
  defaultMind: v.optional(label),
  services: v.optional(v.record(label, v.union([Service, Provider])), () => ({})),
  jobs: v.optional(v.record(label, Job), () => ({})),
});

export function readHost(path = HOST_PATH) {
  if (!existsSync(path)) throw new Error(`Create ${path} with at least one mind before installing.`);
  // Normalize saved manifests in memory. Never rewrite a person's config on
  // inspection or allow two names for the same host in one manifest.
  const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (saved && typeof saved === "object" && "device" in saved && !("gadget" in saved)) {
    Object.assign(saved, { gadget: saved.device });
    Reflect.deleteProperty(saved, "device");
  }
  const config = v.parse(Manifest, saved);
  const stores = new Map<string, string>();
  const addresses = new Map<string, string>();
  const computers = new Set<string>();
  const computerProviders = new Map<string, string>();
  for (const [alias, { address, configHome, announceComputer, computerProvider }] of Object.entries(config.minds)) {
    const canonical = addressOf(address);
    if (stores.has(canonical)) throw new Error(`Duplicate mind ${canonical}`);
    addresses.set(alias, canonical);
    if (announceComputer) computers.add(canonical);
    if (computerProvider) {
      if (!announceComputer) throw Error("computerProvider requires announceComputer");
      computerProviders.set(canonical, computerProvider);
    }
    stores.set(canonical, configHome ? join(configHome, "iterate") : CONFIG_DIR);
  }
  for (const [alias, canonical] of addresses)
    if (alias !== canonical && stores.has(alias)) throw new Error(`Ambiguous alias ${alias}`);
  const mind = addresses.get(config.defaultMind ?? (addresses.size === 1 ? [...addresses.keys()][0]! : ""));
  if (!mind) throw new Error("Set defaultMind to one of the configured minds");
  const resolve = (value: string) => {
    const address = addresses.get(value) ?? (stores.has(value) ? value : addressOf(value));
    if (!stores.has(address)) throw new Error(`Mind ${value} is not configured in host.json`);
    return address;
  };
  const environment = (values?: Record<string, string>) => ({
    ...values,
    ITERATE_DAEMON_FILE: DAEMON_FILE,
    ...(config.gadget && { ITERATE_GADGET: config.gadget }),
  });
  const services: Record<string, v.InferOutput<typeof Service>> = {};
  const lends = new Set<string>();
  for (const [name, spec] of Object.entries(config.services)) {
    if (name === "daemon" || Object.hasOwn(config.jobs, name))
      throw new Error(`Duplicate or reserved name ${name}`);
    const env = environment(spec.env);
    if ("argv" in spec) services[name] = { argv: spec.argv, env };
    else {
      const address = spec.mind ? resolve(spec.mind) : mind;
      const args = [address, spec.context ?? "/", spec.name];
      const key = JSON.stringify(args);
      if (lends.has(key)) throw new Error(`Duplicate lend ${spec.name} on ${address}`);
      lends.add(key);
      services[name] = {
        argv: [process.execPath, process.argv[1]!, "_provider", spec.provide, ...args],
        env,
      };
    }
  }
  if (Object.hasOwn(config.jobs, "daemon")) throw new Error("Reserved job name daemon");
  for (const job of Object.values(config.jobs)) job.env = environment(job.env);
  return { mind, resolve, stores, addresses, computers, computerProviders, services, jobs: config.jobs };
}

export async function runProvider([path, mind, context, name]: string[]) {
  if (!path || !name || !mind || !context) throw new Error("Missing managed provider arguments");
  const file = await importProvidedFile(path);
  using client = await connectDaemon({ name });
  using handle = await client.provideFile(name, file, { mind, context });
  await client.closed;
}

export function hostLogs(name = "daemon") {
  const path = join(STATE, v.parse(label, name) + ".log");
  return readRotatedLog(path, 32 * 1024);
}

function log(line: string) {
  const path = join(STATE, "daemon.log");
  const text = `${new Date().toISOString()} ${line}\n`;
  if (process.stderr.isTTY) process.stderr.write(text);
  try {
    appendLog(path, Buffer.from(text));
  } catch {
    process.stderr.write(text);
  }
}

export async function runHost(version: string) {
  const config = readHost();
  // Ambient bearer tokens must reach neither supervised programs nor other minds.
  if (process.env.ITERATE_MIND_TOKEN) throw new Error("Unset ITERATE_MIND_TOKEN and use a per-mind store");
  const supervisor = new Supervisor(STATE, { onAlert: log });
  const shutdown = Promise.withResolvers<void>();
  const stop = () => shutdown.resolve();
  const daemon = await startDaemon({
    version,
    mind: config.mind,
    addressOf: config.resolve,
    log,
    connect: (address) =>
      connectMind({ address, signIn: false, reconnect: false, configDir: config.stores.get(address)! }),
    computer(address) {
      if (!config.computers.has(address)) return;
      const session = readSession(mindApiUrlOf(address), config.stores.get(address));
      // Older CLI sessions omit the default iterate scope. The authenticated root
      // still decides whether this session may provide a gadget.
      if (!session || (session.scope !== undefined && session.scope !== "iterate")) return;
      return computerName(STATE, address);
    },
    computerProvider: (address) => config.computerProviders.get(address),
    endsAt(address) {
      const end = readSession(mindApiUrlOf(address), config.stores.get(address))?.expiresAt;
      return end ? Date.parse(end) : undefined;
    },
    host: {
      status: () => supervisor.status(),
      async control(action: Control, name?: string) {
        if (action === "reload") {
          const next = readHost();
          if (
            config.mind !== next.mind ||
            !isDeepStrictEqual(config.stores, next.stores) ||
            !isDeepStrictEqual(config.addresses, next.addresses)
          )
            throw new Error("Restart the daemon to change minds or sign-in stores");
          await supervisor.apply(next.services, next.jobs);
          config.computers = next.computers;
          config.computerProviders = next.computerProviders;
        } else if (action === "restart") {
          if (name) return supervisor.restart(name);
          setTimeout(stop, 100);
        } else if (action === "run-job" && name) {
          const result = await supervisor.runJob(name);
          if (!result.ok) throw new Error(result.error || `Job failed. Run iterate daemon logs ${name}`);
        } else throw new Error("Unknown host command");
      },
    },
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Timers using a monotonic clock pause during sleep on both platforms. Detect
  // elapsed wall time instead, then let the network settle before coalescing jobs.
  let last = Date.now();
  const check = setInterval(() => {
    const now = Date.now();
    if (now - last > 15_000) supervisor.wake();
    last = now;
  }, 5_000);
  try {
    await supervisor.apply(config.services, config.jobs);
    await shutdown.promise;
  } finally {
    clearInterval(check);
    try {
      await supervisor.close();
    } finally {
      daemon.stop();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}
