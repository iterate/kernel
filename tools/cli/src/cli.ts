// cli.ts — THE `iterate` CLI: sign in to a mind by its address, run scripts in it, and lend it
// what runs on this machine (a file's functions, a local port, this computer). A profile
// (./config.ts) names one mind; `--config <name>`, a folder mapped to a profile, the default
// profile, or the only one picks it, and `--mind <address>` overrides it for one command. Every
// connection is the Node client's (./node.ts `connectMind`).
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { text as streamText } from "node:stream/consumers";
import { dirname, join, sep } from "node:path";
import process from "node:process";
import repl from "node:repl";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RpcTarget } from "capnweb";
import { createCli, os, yamlTableConsoleLogger } from "trpc-cli";
import { z } from "zod";
import {
  addressOf,
  connectMind,
  discoveredMind,
  mindToken,
  openForSignIn,
  signInToMind,
} from "./node.ts";
import {
  mindApiUrlOf,
  mindMcpUrlOf,
  mindProvideConnectResourceOf,
  ownSandboxOf,
} from "iterate/mind-api";
import { MCP_CLIENTS, type McpClient, mcpAddArgvOf } from "./mcp-clients.ts";
import { connectChatgpt } from "./chatgpt.ts";
import { isCodingAgent } from "./coding-agent.ts";
import {
  endKeptSignIn,
  KeptSignIn,
  keptSignInOf,
  lockKept,
  parsed,
  SIGN_IN_FILE,
  tokensMadeThrough,
  writeKeptSignIn,
} from "./cloudflare-access.ts";
import { deployMind } from "./deploy.ts";
import {
  gitCredential,
  type GitCredentialIo,
  gitHostOf,
  isHostOfMind,
  mindOfGitHost,
  personIsThere,
  writeGitConfig,
} from "./git.ts";
import {
  IDENTITIES,
  type IdentityIo,
  postIdentity,
  shownIdentity,
} from "./identity.ts";
import { installerAccess } from "./installer.ts";
import { recoverOwner } from "./recover.ts";
import { runFs } from "./fs.ts";
import { loginFlowFor, unexpectedUser } from "./device-login/flow.ts";
import { revokeSession } from "./oauth.ts";
import { bridgeAppend, bridgeKeyOf, bridgeToken } from "./bridge-key.ts";
import {
  importProvidedFile,
  nameOfFile,
  type ProvidedFile,
  runProvide,
} from "./provide.ts";
import { finalStateOf, type ProvideState } from "./provide-state.ts";
import { runTunnel } from "./tunnel.ts";
import { startDaemon } from "./daemon.ts";
import {
  connectDaemon,
  DAEMON_FILE,
  readDaemonFile,
  runningDaemon,
} from "./daemon-client.ts";
import { shareMyComputer } from "./share-my-computer.ts";
import {
  CONFIG_DIR,
  CONFIG_PATH,
  DEFAULT_CONFIG_NAME,
  readConfig,
  readConfigFile,
  readSession,
  removeSession,
  setConfigMind,
  writeConfigFile,
} from "./config.ts";

const isAgent = isCodingAgent(process.env);
let configFlagOverride: string | undefined;
const consumeCliStringFlag = (flagName: string): string | undefined => {
  const args = process.argv.slice(2);
  const flagIndex = args.indexOf(flagName);
  if (flagIndex === -1) return undefined;
  const value = args[flagIndex + 1];
  if (!value || value.startsWith("-"))
    throw new Error(`${flagName} requires a value`);
  process.argv.splice(flagIndex + 2, 2);
  return value;
};

/**
 * Which profile to use. Priority: --config flag > workspace match (walk up from cwd) > default >
 * the only profile > `default`.
 */
const resolveConfigName = (workspacePath: string): string => {
  const configFile = readConfigFile();
  const known = (name: string) =>
    name === DEFAULT_CONFIG_NAME || Boolean(configFile.configs?.[name]);
  const available = () =>
    Object.keys(configFile.configs || {}).join(", ") || "(none)";
  if (configFlagOverride) {
    if (!known(configFlagOverride))
      throw new Error(
        `Profile "${configFlagOverride}" not found. Available: ${available()}`,
      );
    return configFlagOverride;
  }
  for (let dir = workspacePath; dir && dir !== "/"; dir = dirname(dir)) {
    const match = configFile.workspaces?.[dir];
    if (!match) continue;
    if (!known(match))
      throw new Error(
        `Workspace "${dir}" maps to profile "${match}", which doesn't exist.`,
      );
    return match;
  }
  if (configFile.default) {
    if (!known(configFile.default))
      throw new Error(
        `Default profile "${configFile.default}" doesn't exist. Available: ${available()}`,
      );
    return configFile.default;
  }
  const names = Object.keys(configFile.configs || {});
  return names.length === 1 ? names[0]! : DEFAULT_CONFIG_NAME;
};

/** THE MIND A COMMAND TALKS TO, AS ITS ADDRESS: `--mind` as a person typed it, read here once
 *  (node.ts `addressOf`) and as discovery keeps it; else the profile's, which `login` stored.
 *  What this answers is handed on as it is: a second reading would put `iterate.` before a
 *  control plane at a zone's apex. */
const resolveMind = async (given?: string): Promise<string> => {
  if (given) return (await discoveredMind(addressOf(given))).address;
  // In a sandbox the platform names the mind (iterate/mind-api `sandboxVariablesOf`): no profile
  // is needed there. `--config` still picks a profile.
  const told =
    process.env.ITERATE_SANDBOX?.trim() && process.env.ITERATE_MIND?.trim();
  if (told && !configFlagOverride) return addressOf(told);
  const name = resolveConfigName(process.cwd());
  const config = readConfig(name);
  if (config instanceof Error) throw config;
  if (!config.mind)
    throw new Error(
      `Profile "${name}" names no mind. Run \`iterate login <address>\`, e.g. iterate login example.com.`,
    );
  return config.mind;
};

/** A connection to the mind at `address`, as `resolveMind` answered it. */
const connect = (address: string) => connectMind({ address });

/** When the stored sign-in to the mind at `address` ends, as epoch ms: what a lend hands over
 *  before (provide.ts, THE HANDOVER). A token given in the environment has no end known here. */
function signInEndsAt(address: string): number | undefined {
  if (process.env.ITERATE_MIND_TOKEN?.trim()) return undefined;
  const ends = Date.parse(readSession(mindApiUrlOf(address))?.expiresAt || "");
  return Number.isFinite(ends) ? ends : undefined;
}

/** `iterate provide`'s lend, with a sign-in or (`key`) the bridge's own key, until Ctrl-C. */
async function provideWith(input: {
  address: string;
  file: ProvidedFile;
  name: string;
  context?: string;
  key?: string;
  paths?: string;
  report?: (state: ProvideState) => void;
}) {
  const { address, file, name, context, report } = input;
  if (!input.key) {
    // runProvide owns the connection from here, and every one `reconnect` opens
    await runProvide({
      connection: await connect(address),
      reconnect: () => connect(address),
      file,
      name,
      context,
      endsAt: () => signInEndsAt(address),
      report,
    });
    return;
  }
  // THE BRIDGE'S OWN KEY (bridge-key.ts): each connection asks for a new token, which lives
  // an hour. The first waits for a member to allow the key. A later one does not: a key that
  // a member removed is refused, and the bridge says so and ends.
  const key = await bridgeKeyOf(input.key);
  const paths = input.paths?.split(",").map((path) => path.trim());
  // ITERATE_KEY_TOKEN_SECONDS: a test's, to see a token end without waiting an hour
  const seconds = Number(process.env.ITERATE_KEY_TOKEN_SECONDS) || undefined;
  let tokenEndsAt = 0;
  const connectWithKey = async (wait?: (line: string) => void) => {
    const token = await bridgeToken({
      address,
      name,
      key,
      paths,
      seconds,
      wait,
      report,
    });
    // a key's token lives the hour, or the seconds asked for
    tokenEndsAt = Date.now() + (seconds || 3600) * 1000;
    return connectMind({ address, token, signIn: false });
  };
  await runProvide({
    connection: await connectWithKey((line) => console.error(line)),
    reconnect: () => connectWithKey(),
    file,
    name,
    context,
    append: bridgeAppend(address, key),
    endsAt: () => tokenEndsAt,
    report,
  });
}

/** What `iterate login` takes. */
export const LoginInput = z.object({
  address: z
    .string()
    .meta({ positional: true })
    .describe("The mind's address, e.g. example.com"),
  device: z
    .boolean()
    .optional()
    .describe(
      "Approve from a browser on any device, when the mind's issuer offers it: the default over SSH, on Linux with no display, and under a coding agent",
    ),
  expectUser: z
    .string()
    .optional()
    .describe("Refuse and end a session for anyone but this email"),
});

/** `--device` takes an optional `true` or `false`, so the parser reads the word after it as its
 *  value: `iterate login --device example.com` lost its address. Here a `--device` of `login` that
 *  no `true` or `false` follows is spelled `--device=true`, and the next word stays what it was. */
export const loginArgvOf = (argv: string[]): string[] =>
  argv[0] === "login"
    ? argv.map((arg, index) =>
        arg === "--device" && !["true", "false"].includes(argv[index + 1] ?? "")
          ? "--device=true"
          : arg,
      )
    : argv;

/** `iterate login`: sign in to the mind at `address` (as `addressOf` read it from what a person
 *  typed), check who that is, and make it the profile's mind. `chatgpt connect` signs in by this
 *  too. */
const login = async (input: {
  address: string;
  device?: boolean;
  expectUser?: string;
}) => {
  const mind = await discoveredMind(input.address);
  const resource = mindApiUrlOf(mind.address);
  const session = await signInToMind(mind, resource, {
    flow: loginFlowFor({
      device: input.device,
      env: process.env,
      platform: process.platform,
    }),
  });
  using connection = await connectMind({
    address: mind.address,
    token: session.token,
  });
  const who = await connection.itx.whoami();
  const unexpected = unexpectedUser(who.principal?.email, input.expectUser);
  if (unexpected) {
    removeSession(resource);
    await revokeSession(session).catch(() => {});
    throw new Error(unexpected);
  }
  const name = resolveConfigName(process.cwd());
  setConfigMind(name, mind.address);
  return {
    message: `Signed in to ${mind.address} as ${who.principal?.email || who.principal?.actor || "someone the mind does not name"}`,
    profile: name,
    expiresAt: session.expiresAt,
  };
};

/** How git's credential helper reaches the CLI's sign-in to the mind at `address` (./git.ts). */
const gitCredentialIo = (address: string): GitCredentialIo => ({
  say: (line) => console.error(line),
  async session({ leastLeftMs, signIn, anew }) {
    const resource = mindApiUrlOf(address);
    if (anew) removeSession(resource);
    const token = await mindToken({
      address,
      resource,
      leastLeftMs,
      signIn: signIn ? {} : false,
    });
    const stored = readSession(resource);
    if (stored?.token === token) return stored;
    // a token from the environment (ITERATE_MIND_TOKEN): the issuer is found by discovery
    const mind = await discoveredMind(address);
    return {
      issuer: mind.issuer,
      tokenEndpoint: mind.endpoints.token,
      clientId: "",
      token,
    };
  },
  // in a sandbox of this mind: the mind's own token for the repo, by the sandbox's own session
  ...(ownSandboxOf(process.env, address) && {
    async repoToken(repo, host) {
      using connection = await connectMind({ address });
      const mindUrl = await connection.itx.url();
      if (!isHostOfMind(host, mindUrl))
        throw new Error(
          `${host} is no host of this mind (${mindUrl}), so it gets no token`,
        );
      const token = await connection.itx.cfArtifacts
        .get(repo)
        .createToken("write", 300);
      return token.plaintext;
    },
  }),
});

/** THE COMMAND THAT GIT RUNS AS ITS HELPER for a host of the mind at `address`: this same CLI,
 *  by the Node and the file that run now. A CLI that npx fetched lives in npx's cache, which npm
 *  may clear, so that one is named as `npx` finds it again. */
const gitHelperCommandOf = (address: string) => {
  const script = realpathSync(process.argv[1]!);
  const cli = script.includes(`${sep}_npx${sep}`)
    ? ["npx", "--yes", "iterate"]
    : [process.execPath, script];
  return shellCommand([...cli, "git-credential", "--mind", address]);
};

/** `iterate git-credential --mind <address> <operation>`, as git runs it (./git.ts): its answer
 *  goes to stdout as it is, with no logger between. */
const runGitCredential = async (args: string[]): Promise<number> => {
  const at = args.indexOf("--mind");
  const address = at >= 0 ? args[at + 1] : undefined;
  const operation = args.filter(
    (_arg, index) => at < 0 || (index !== at && index !== at + 1),
  )[0];
  if (!address || !operation) {
    console.error(
      "iterate git-credential is git's own helper: `iterate git setup <host>` tells git how to run it.",
    );
    return 1;
  }
  process.stdout.write(
    await gitCredential({
      operation,
      asked: await streamText(process.stdin),
      address,
      interactive: personIsThere(process.env, Boolean(process.stderr.isTTY)),
      io: gitCredentialIo(address),
    }),
  );
  return 0;
};

const mindOption = z
  .string()
  .optional()
  .describe("The mind's address, e.g. example.com (default: the profile's)");

/** The same, as a command's one argument. */
const mindArgument = mindOption.meta({ positional: true });

/** `iterate mcp <client>`: the command that adds the mind's MCP server to that coding agent
 *  (./mcp-clients.ts), printed, or run with `--exec`. */
const mcpCommand = (client: McpClient) =>
  os
    .input(
      z.object({
        mind: mindOption,
        exec: z
          .boolean()
          .optional()
          .describe("Run the command instead of printing it"),
      }),
    )
    .meta({
      description: `The command that adds the mind's MCP server to ${MCP_CLIENTS[client].title}, for all your folders: printed, or run with --exec. ${MCP_CLIENTS[client].title} then signs in with the mind's issuer`,
    })
    .handler(async ({ input }) => {
      const [command, ...args] = mcpAddArgvOf(
        client,
        mindMcpUrlOf(await resolveMind(input.mind)),
      );
      if (!input.exec) {
        // stdout carries the command alone, so `eval "$(iterate mcp claude)"` runs it
        console.log(shellCommand([command!, ...args]));
        return;
      }
      const run = spawnSync(command!, args, { stdio: "inherit" });
      if (run.error)
        throw new Error(`Could not start ${command}: ${run.error.message}`, {
          cause: run.error,
        });
      process.exit(run.status ?? 1);
    });

/** THE ADDRESS THAT THE TWO `identity` COMMANDS ASK: `--mind` as a person typed it, read here
 *  alone, with no discovery (no other host is asked first), else the profile's. */
const identityAddressOf = async (given?: string) =>
  given ? addressOf(given) : resolveMind();

/** How the two `identity` commands talk with the mind (identity.ts). */
const identityIo: IdentityIo = {
  dir: IDENTITIES,
  fetcher: (request) => fetch(request),
  pause: (ms) => sleep(ms),
  say: (line) => console.error(line),
};

const launcherProcedures = {
  deploy: os
    .input(
      z.object({
        domain: z
          .string()
          .optional()
          .describe(
            "The mind's domain: a zone of the account, or one to buy or bring",
          ),
        account: z
          .string()
          .optional()
          .describe("The Cloudflare account, by id or name"),
        newAccount: z
          .boolean()
          .optional()
          .describe("Make a new Cloudflare account for the mind"),
        newSignIn: z
          .boolean()
          .optional()
          .describe("Drop the kept Cloudflare sign-in and start a new one"),
        owner: z
          .string()
          .optional()
          .describe(
            "The owner's email address (default: the Cloudflare login's; for a mind that is there already: the owners it has)",
          ),
        ownerEmailPatterns: z
          .string()
          .optional()
          .describe(
            "More owners by pattern: *@<domain> makes EVERY address at exactly that domain an owner, who proves the address with Cloudflare and adds a passkey; a comma between two; none takes them away. Name a domain only when its mail is the company's own (default: none; for a mind that is there already: what it has)",
          ),
        devMind: z
          .boolean()
          .optional()
          .describe(
            "For a new mind: a dev mind, for tests. An owner who proves their address with Cloudflare is signed in with no passkey. It holds on a mind where no passkey was ever added, so it is refused over a mind that is there and is no dev mind",
          ),
        mcpTarget: z
          .string()
          .optional()
          .describe(
            "The method of the config's class that says what the mind's own MCP server offers: its instructions, the description of run, more tools and skills (the default config has mcp); none takes it away, and the platform's defaults then answer (for a mind that is there already: what it has)",
          ),
        contextFacets: z
          .string()
          .optional()
          .describe(
            "JSON array of shared-loaderId config facets attached to every context (ITERATE.contextFacets); `none` takes them away (for a mind that is there already: what it has)",
          ),
        controlPlaneHostname: z
          .string()
          .optional()
          .describe(
            "Where the mind's sign-in, API and MCP server answer: the domain itself, or one label under it (default: iterate.<domain>; for a mind that is there already: the one it has)",
          ),
        egressGateway: z
          .string()
          .optional()
          .describe(
            "The stack's egress gateway: a Worker of the account, by name, that carries what the mind's itx.fetch sends out of the stack, each request with its secret in. It is trusted as the vault is. `none` takes it away (default: none; for a mind that is there already: what it has)",
          ),
        mailForwardTo: z
          .string()
          .optional()
          .describe(
            "Forward each mail to the mind there as it arrived, a verified destination address of the account's Email Routing; none stops it (default: none; for a mind that is there already: the one it has)",
          ),
        kernelRepo: z
          .string()
          .optional()
          .describe(
            "For a new mind: the https address of the kernel repo (default: https://git.iterate.com/repos/kernel, or none with --source). The deploy builds it, and the mind clones it at birth as its own /repos/kernel. /tree/<branch> or /commit/<the commit's whole id> after the address names a branch or one commit of it. Refused over a mind that is there, whose own /repos/kernel is what a deploy builds",
          ),
        configRepo: z
          .string()
          .optional()
          .describe(
            "For a new mind: the https address of the repo that its config starts as (default: https://git.iterate.com/repos/config-template). The mind clones it at birth as its own /repos/config, and the repos that its package.json names from beside it. /tree/<branch> or /commit/<the commit's whole id> after the address names a branch or one commit of it. none starts the mind with empty repos, which get their code by pushes. Refused over a mind that is there",
          ),
        repo: z
          .array(z.string())
          .optional()
          .describe(
            "For a new mind, once for each repo: /repos/<name>=<address>, where the mind clones that repo from at birth. The address is the repo's page in a mind's git app: https://git.<domain>/repos/<name> for its main, with /tree/<branch> after it for a branch, or /commit/<the commit's whole id of 40 characters> for one commit. It wins over what the config repo's package.json says of that repo, and /repos/kernel and /repos/config may be named so. Anyone must be able to read the repo. Refused over a mind that is there",
          ),
        zones: z
          .string()
          .optional()
          .describe(
            "The mind's whole list of domains, each a zone of the account, a comma between two, the mind's first domain first. The mind takes each whole: its hostnames and its mail, with an Email Sending domain that is there already. A domain that leaves the list loses its records, routes and mail (default: the domain; for a mind that is there already: the ones it has)",
          ),
        traceSampling: z
          .string()
          .optional()
          .describe(
            "The share of requests whose trace Cloudflare keeps, from 0 to 1, for every Worker of the mind; default keeps every one (default: 1; for a mind that is there already: the one it has)",
          ),
        buy: z
          .boolean()
          .optional()
          .describe("Buy the domain at Cloudflare's price without a question"),
        yes: z
          .boolean()
          .optional()
          .describe(
            "Answer yes to the other questions: a domain you bring, a deploy over a mind that is there already",
          ),
        eraseRecords: z
          .boolean()
          .optional()
          .describe(
            "A domain of the account that is in use: erase every DNS record and Workers route on it without a question",
          ),
        source: z
          .string()
          .optional()
          .describe(
            "A checkout of iterate's kernel on this computer to deploy, whatever it holds, over any mind (default: none; a new mind's kernel is the repo that --kernel-repo names, iterate's own with no flag, and a mind that is there builds its own /repos/kernel)",
          ),
        ref: z
          .string()
          .optional()
          .describe("A branch of the kernel repo to deploy (default: main)"),
        plan: z
          .boolean()
          .optional()
          .describe(
            "Change nothing: over a mind that is there already, write the stack's plan (Alchemy's, of each resource: noop, update, create, delete) to plan.log beside the deploy's config, with the same sign-in, source and config as a deploy",
          ),
        setup: z
          .boolean()
          .default(true)
          .meta({ negatable: true })
          .describe(
            "With a person at the terminal, after the deploy: wait for Enter and open the mind's home URL in the browser to continue setup",
          ),
        signIn: z
          .boolean()
          .default(true)
          .meta({ negatable: true })
          .describe(
            "After the deploy, sign this computer in to the mind on the way to setup, so iterate commands reach it (a new owner adds their first passkey on the way)",
          ),
        mcp: z
          .string()
          .optional()
          .describe(
            "The coding agents on this computer that get the mind's MCP server: claude, codex, grok, agy with a comma between, all (those found) or none (default: with a person there, a question on a first deploy; else none)",
          ),
      }),
    )
    .meta({
      description:
        "Deploy a mind into your own Cloudflare account, at its own domain: sign in at Cloudflare, choose the account and the domain, and the stack is deployed from this computer. A mind that is there already is deployed over, with its own config",
    })
    .handler(async ({ input }) => deployMind(input)),
  recover: os
    .input(
      z.object({
        domain: z.string().describe("A domain of the mind"),
        account: z
          .string()
          .optional()
          .describe("The Cloudflare account, by id"),
        owner: z
          .string()
          .describe("The email address of the owner who has no passkey left"),
        yes: z
          .boolean()
          .optional()
          .describe("Revoke and make the link without a question"),
      }),
    )
    .meta({
      description:
        "For an owner with no passkey left, run by whoever holds the mind's Cloudflare account: sign in at Cloudflare, revoke that owner's passkeys, and print a link that signs the owner in once to add a new one",
    })
    .handler(async ({ input }) => recoverOwner(input)),
  installer: os
    .input(
      z.object({
        domain: z.string().describe("A domain of the mind"),
        account: z
          .string()
          .optional()
          .describe("The Cloudflare account, by id"),
        minutes: z
          .number()
          .optional()
          .describe("How long the way in lasts (default 30, at most 120)"),
        out: z
          .string()
          .optional()
          .describe("The file that gets the token, for its owner alone"),
        by: z
          .string()
          .optional()
          .describe("Who installs, as the mind's /sessions page shows it"),
        end: z
          .boolean()
          .optional()
          .describe("End every installer's way into the mind now"),
      }),
    )
    .meta({
      description:
        "For whoever installs a mind and holds its Cloudflare account: make a token that acts in the mind as a member for some minutes (ITERATE_MIND_TOKEN, a bearer for the API and MCP), or end it",
    })
    .handler(async ({ input }) => installerAccess(input)),
  // A KEPT SIGN-IN AT CLOUDFLARE (cloudflare-access.ts): `iterate deploy` with nobody at
  // Cloudflare's page, by the same sign-in as a person's. The sign-in goes to a file or to a secret
  // store through a pipe, never through a flag's value, which stays in the shell's history.
  cloudflare: {
    signIn: os
      .input(
        z.object({
          file: z
            .string()
            .optional()
            .describe("Keep the sign-in in this new file, mode 600"),
          print: z
            .boolean()
            .optional()
            .describe(
              "Print the sign-in as one JSON document on standard output, for a pipe into a secret store (e.g. | doppler secrets set NAME > /dev/null, since doppler prints the value it sets); the page and the code go to standard error",
            ),
        }),
      )
      .meta({
        description: `Sign in at Cloudflare for \`iterate deploy\` with nobody at Cloudflare's page: the deploy's scopes and offline_access. A deploy uses it with ${SIGN_IN_FILE}=<file>, and rewrites the file at each renewal`,
      })
      .handler(async ({ input }) => {
        if (Boolean(input.file) === Boolean(input.print))
          throw new Error(
            "Say where the sign-in goes: --file <path>, or --print.",
          );
        if (input.print && process.stdout.isTTY)
          throw new Error(
            "--print writes the sign-in's tokens to standard output: pipe it into a secret store, or use --file.",
          );
        if (input.file && existsSync(input.file))
          throw new Error(
            `${input.file} is there already. Sign out of the sign-in in it first (iterate cloudflare sign-out --file ${input.file}), or choose another path.`,
          );
        const kept = await keptSignInOf(({ url, code, minutes }) =>
          console.error(
            `Open this page, check that it shows the code ${code}, select ONLY the mind's account, and approve. The code works for ${minutes} minutes.\n\n  ${url.href}\n`,
          ),
        );
        if (!input.file) {
          process.stdout.write(`${JSON.stringify(kept)}\n`);
          return;
        }
        try {
          writeKeptSignIn(input.file, kept);
        } catch (error) {
          // a grant that nobody holds is ended
          await endKeptSignIn(kept);
          throw new Error(
            `The sign-in could not be written to ${input.file} (${error instanceof Error ? error.message : String(error)}), so it is revoked. Run the command again.`,
          );
        }
        return {
          message: `Kept in ${input.file} (mode 600). Deploy with ${SIGN_IN_FILE}=${input.file}. End it with iterate cloudflare sign-out --file ${input.file}.`,
        };
      }),
    signOut: os
      .input(
        z.object({
          file: z
            .string()
            .optional()
            .describe(
              "The file of the sign-in, deleted after the revocation (default: the sign-in's JSON on standard input)",
            ),
        }),
      )
      .meta({
        description:
          "Revoke a kept sign-in at Cloudflare (iterate cloudflare sign-in), and delete its file. A secret store's copy is yours to delete",
      })
      .handler(async ({ input }) => {
        if (!input.file && process.stdin.isTTY)
          throw new Error(
            "Name the sign-in: --file <path>, or its JSON on standard input.",
          );
        // a deploy that renews the sign-in while it is revoked would keep a live one in the file
        if (input.file) lockKept(input.file);
        const text = input.file
          ? readFileSync(input.file, "utf8")
          : await streamText(process.stdin);
        const kept = parsed(KeptSignIn, text);
        if (!kept)
          throw new Error(
            `${input.file || "Standard input"} holds no sign-in of iterate cloudflare sign-in.`,
          );
        // read before the revocation, while the access works: these tokens outlive it
        const made = await tokensMadeThrough(kept).catch(() => undefined);
        const refused = await endKeptSignIn(kept);
        if (refused.length > 0)
          throw new Error(
            `Cloudflare did not take the revocation (${refused.join("; ")}). Nothing is deleted. Run the command again.`,
          );
        if (input.file) rmSync(input.file, { force: true });
        const tokens = made
          ? made.length > 0
            ? `The API tokens that deploys made stay until you delete them: ${made.map((found) => `${found.tokens.join(", ")} in ${found.account} (${found.page})`).join("; ")}. Deleting them turns off the mind's telemetry until its next deploy.`
            : "Deploys made no API token in the accounts that it reached."
          : "Its access had ended, so the API tokens that deploys made were not listed: look for iterate-<stage>-telemetry-catalog and -analytics on each account's API tokens page. They stay until you delete them.";
        return {
          message: `Revoked at Cloudflare${input.file ? `, and ${input.file} is deleted` : ""}. ${tokens}`,
        };
      }),
  },
  identity: {
    show: os
      .input(z.object({ mind: mindArgument }))
      .meta({
        description:
          "The mind's id, the hostnames of its last identity record, how many records are on this computer and how many of them the mind publishes, and where its identity key is",
      })
      .handler(async ({ input }) =>
        shownIdentity(await identityAddressOf(input.mind), identityIo),
      ),
    post: os
      .input(z.object({ mind: mindArgument }))
      .meta({
        description:
          "Post the identity records on this computer that the mind does not publish yet, and the last one again, which makes the mind's stack deliver what it still owes its own log. Then, with the identity key on this computer, sign and post the record that lists the stack's key, when no record lists it yet: until then the mind signs nothing as itself. `iterate deploy` does this itself; this is for a post that failed",
      })
      .handler(async ({ input }) => {
        const address = await identityAddressOf(input.mind);
        const done = await postIdentity(
          { controlPlaneHostname: address },
          identityIo,
        );
        if (!done)
          return {
            message: `This computer holds no identity records of the mind at ${address}: the computer that first deployed it does.`,
          };
        const { mindId: mind, taken, here, published } = done;
        if (published === undefined)
          return {
            mind,
            message:
              "The mind publishes a record that is not on this computer, so nothing here continues its log. Nothing was posted.",
          };
        return {
          mind,
          message: [
            taken
              ? `The mind took ${taken} of the ${here} records on this computer.`
              : `The mind had the ${here} records on this computer, and took the last one again.`,
            published === here
              ? "Its published log shows them all."
              : `Its published log shows ${published} of them.`,
          ].join(" "),
        };
      }),
  },
  git: {
    setup: os
      .input(
        z.object({
          host: z
            .string()
            .meta({ positional: true })
            .describe(
              "The host that serves the mind's repos, e.g. git.example.com",
            ),
          mind: z
            .string()
            .optional()
            .describe(
              "The mind's address (default: the host without its first label)",
            ),
        }),
      )
      .meta({
        description:
          "Let plain git clone, pull and push at a mind's git host with this computer's sign-in: sign in if needed, and set git's credential helper for that one host",
      })
      .handler(async ({ input }) => {
        const host = gitHostOf(input.host);
        // in a sandbox of the mind there is nobody to sign in: the helper asks the mind itself
        const told = process.env.ITERATE_MIND?.trim().toLowerCase() || "";
        if (!input.mind && ownSandboxOf(process.env, told)) {
          using connection = await connectMind({ address: told });
          const mindUrl = await connection.itx.url();
          if (!isHostOfMind(host, mindUrl))
            throw new Error(
              `${host} is no host of this sandbox's mind (${mindUrl}): a sandbox's git is set up for its own mind's host alone.`,
            );
          writeGitConfig({
            host,
            helper: gitHelperCommandOf(told),
            namesRepo: true,
          });
          return {
            message: `Git is set up for https://${host} in this sandbox, with no sign-in: it asks ${told} for each repo's token.`,
          };
        }
        const mind = await discoveredMind(
          addressOf(input.mind || mindOfGitHost(host)),
        );
        const signedIn =
          readSession(mindApiUrlOf(mind.address)) ||
          process.env.ITERATE_MIND_TOKEN?.trim()
            ? undefined
            : (await login({ address: mind.address })).message;
        writeGitConfig({ host, helper: gitHelperCommandOf(mind.address) });
        // one token now, so a host that is not this mind's, or a sign-in that cannot be used for
        // it, is said here and not at the first clone
        const said: string[] = [];
        const credential = await gitCredential({
          operation: "get",
          asked: `protocol=https\nhost=${host}\n\n`,
          address: mind.address,
          interactive: true,
          io: {
            ...gitCredentialIo(mind.address),
            say: (line) => said.push(line),
          },
        });
        if (!credential.startsWith("username="))
          throw new Error(
            `Git's config is written, but no token came for ${host}:\n${said.join("\n")}`,
          );
        return {
          message: `${signedIn ? `${signedIn}. ` : ""}Git is set up for https://${host}. Run your git command again.`,
        };
      }),
  },
  login: os
    .input(LoginInput)
    .meta({ description: "Sign in to a mind and make it the profile's mind" })
    .handler(async ({ input }) =>
      login({ ...input, address: addressOf(input.address) }),
    ),
  logout: os
    .input(z.object({ mind: mindOption }))
    .meta({
      description:
        "End this machine's sign-ins to the mind (for its API, and to hand in a mind that runs here) at its issuer, and forget them",
    })
    .handler(async ({ input }) => {
      const address = await resolveMind(input.mind);
      const ended: string[] = [];
      for (const resource of [
        mindApiUrlOf(address),
        mindProvideConnectResourceOf(address),
      ]) {
        const session = readSession(resource);
        if (!session) continue;
        await revokeSession(session).catch((error: unknown) => {
          console.error(
            `Could not end the sign-in at the issuer (${error instanceof Error ? error.message : String(error)}); it is forgotten here.`,
          );
        });
        removeSession(resource);
        ended.push(resource);
      }
      return {
        message: ended.length
          ? `Signed out of ${address}`
          : `Not signed in to ${address}`,
      };
    }),
  whoami: os
    .input(z.object({ mind: mindOption }))
    .meta({ description: "Who the mind says you are, and where" })
    .handler(async ({ input }) => {
      using connection = await connect(await resolveMind(input.mind));
      return { mind: connection.address, ...(await connection.itx.whoami()) };
    }),
  repl: os
    .input(
      z.object({
        mind: mindOption,
        context: z
          .string()
          .default("/")
          .describe("Context path within the mind"),
      }),
    )
    .meta({
      description: "Open a local Node REPL with itx and RpcTarget in scope",
    })
    .handler(async ({ input }) => {
      using connection = await connect(await resolveMind(input.mind));
      using context = await connection.itx.cd(input.context);
      console.error(
        `Connected to ${connection.address}, context ${input.context}. Use .exit to quit.`,
      );
      // capnweb identifies built-ins by prototype. Evaluate in this process's
      // realm so objects and argument arrays use the transport's constructors.
      const server = repl.start({ prompt: "itx> ", useGlobal: true });
      const initialize = () => {
        server.context.itx = context;
        server.context.RpcTarget = RpcTarget;
      };
      initialize();
      server.on("reset", initialize);
      try {
        const outcome = await Promise.race([
          new Promise<"exit">((resolve) =>
            server.once("exit", () => resolve("exit")),
          ),
          connection.closed,
        ]);
        if (outcome !== "exit") {
          throw new Error(
            `REPL disconnected (${outcome.code}: ${outcome.reason || "connection closed"}). Start a new REPL to reconnect.`,
          );
        }
      } finally {
        server.close();
      }
    }),
  itx: {
    run: os
      .input(
        z
          .object({
            mind: mindOption,
            context: z
              .string()
              .default("/")
              .describe("Context path within the mind"),
            eval: z
              .string()
              .optional()
              .describe(
                "Script body with itx in scope; use return for the result",
              ),
            file: z
              .string()
              .optional()
              .describe("Read the script from a UTF-8 file; - reads stdin"),
          })
          .refine(
            (input) => Boolean(input.eval) !== Boolean(input.file),
            "Specify exactly one of --eval or --file",
          ),
      )
      .meta({ description: "Run an itx script once in the mind" })
      .handler(async ({ input }) => {
        let script = input.eval;
        if (input.file === "-") {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin)
            chunks.push(Buffer.from(chunk));
          script = Buffer.concat(chunks).toString("utf8");
        } else if (input.file) script = await readFile(input.file, "utf8");
        using connection = await connect(await resolveMind(input.mind));
        using context = await connection.itx.cd(input.context);
        return await context.run(`async (itx) => {\n${script}\n}`);
      }),
  },
  mcp: {
    claude: mcpCommand("claude"),
    codex: mcpCommand("codex"),
    grok: mcpCommand("grok"),
    agy: mcpCommand("agy"),
  },
  chatgpt: {
    connect: os
      .input(
        z.object({
          address: z
            .string()
            .optional()
            .meta({ positional: true })
            .describe(
              "The mind's address, e.g. example.com (default: the profile's)",
            ),
          test: z
            .boolean()
            .default(true)
            .meta({ negatable: true })
            .describe(
              "Send one Responses request on the plan after the sign-in",
            ),
        }),
      )
      .meta({
        description:
          "Connect a personal ChatGPT Plus or Pro plan to the mind: sign in with ChatGPT in this computer's browser, on 127.0.0.1:1455; the mind gets the tokens and keeps them",
      })
      .handler(async ({ input }) => {
        const address = await resolveMind(input.address);
        // a first-time user runs this one command: no sign-in here is `iterate login` first
        if (
          !process.env.ITERATE_MIND_TOKEN?.trim() &&
          !readSession(mindApiUrlOf(address))
        )
          console.error((await login({ address })).message);
        using connection = await connect(address);
        return await connectChatgpt({
          itx: connection.itx,
          address: connection.address,
          test: input.test,
          print: (line) => console.error(line),
          openBrowser: (url) =>
            openForSignIn(url, (line) => console.error(line)),
        });
      }),
  },
  useMyComputer: os
    .input(
      z.object({
        mind: mindOption,
        name: z
          .string()
          .regex(/^[a-zA-Z][a-zA-Z0-9]*$/)
          .optional()
          .describe("Computer capability name, e.g. jonasComputer"),
      }),
    )
    .meta({
      description:
        "Share this computer with a mind until Ctrl-C: run commands and read and write files (on a Mac, native dialogs and Swift too). The same as `iterate provide` of use-my-computer.ts",
    })
    .handler(async ({ input }) => {
      const address = await resolveMind(input.mind);
      // shareMyComputer owns the connection from here, and every one `reconnect` opens
      await shareMyComputer({
        connection: await connect(address),
        reconnect: () => connect(address),
        endsAt: () => signInEndsAt(address),
        name: input.name,
      });
    }),
  tunnel: os
    .input(
      z.object({
        port: z
          .number()
          .int()
          .min(1)
          .max(65535)
          .meta({ positional: true })
          .describe("The local port to serve, e.g. Vite's 5173"),
        name: z
          .string()
          .optional()
          .describe(
            "The tunnel's name: the tunnel is at <name>.<the mind's first zone> (default: a random one)",
          ),
        hostname: z
          .string()
          .optional()
          .describe(
            "Serve on this hostname of the mind instead of the name's, e.g. hello.tunnels.example.com",
          ),
        public: z
          .boolean()
          .optional()
          .describe("Anyone may use it (default: signed-in visitors only)"),
        mind: mindOption,
      }),
    )
    .meta({
      description:
        "Serve a local port on a mind host until Ctrl-C, WebSockets included",
    })
    .handler(async ({ input }) => {
      const address = await resolveMind(input.mind);
      // runTunnel owns the connection from here, and every one `reconnect` opens
      await runTunnel({
        connection: await connect(address),
        reconnect: () => connect(address),
        port: input.port,
        tunnelName: input.name,
        hostname: input.hostname,
        public: input.public,
      });
    }),
  provide: os
    .input(
      z.object({
        file: z
          .string()
          .meta({ positional: true })
          .describe(
            "A .ts, .mjs or .js file whose default export, ({ itx }) => ({ someFunction() {} }), answers the functions to lend",
          ),
        name: z
          .string()
          .optional()
          .describe(
            "The capability's name, itx.<name> (default: the file's, whatsapp.ts → whatsapp)",
          ),
        context: z
          .string()
          .optional()
          .describe(
            "The context path to lend on, e.g. /bridges/claude-shortcut (default: session root /)",
          ),
        key: z
          .string()
          .optional()
          .describe(
            "A file for this bridge's own key, made on the first run: a member allows it once at the link printed, and the bridge then connects with no sign-in, for as long as the key is allowed",
          ),
        paths: z
          .string()
          .optional()
          .describe(
            "With --key: where the key may also add events, comma-separated, under /integrations/ (e.g. /integrations/whatsapp/)",
          ),
        json: z
          .boolean()
          .optional()
          .describe(
            "Print one JSON object per line on stdout at each change of state (connecting, live, reconnecting, notAllowed, incompatible, stopped), for a program that keeps the lend; the human lines stay on stderr",
          ),
        mind: mindOption,
      }),
    )
    .meta({
      description:
        "Lend a local file's functions to a mind as itx.<name> until Ctrl-C; the file's folder installs its own dependencies",
    })
    .handler(async ({ input }) => {
      // --json: one state per line on stdout (provide-state.ts), the last one as it ends
      const report = input.json
        ? (state: ProvideState) =>
            process.stdout.write(`${JSON.stringify(state)}\n`)
        : undefined;
      try {
        // the file first: a missing dependency is the answer before any sign-in
        const file = await importProvidedFile(input.file);
        const name = input.name || nameOfFile(input.file);
        const address = await resolveMind(input.mind);
        report?.({ state: "connecting", mind: address, name: `itx.${name}` });
        await provideWith({
          address,
          file,
          name,
          context: input.context,
          key: input.key,
          paths: input.paths,
          report,
        });
        report?.({ state: "stopped", why: "stopped by Ctrl-C or a signal" });
      } catch (error) {
        report?.(finalStateOf(error));
        throw error;
      }
    }),
  daemon: {
    run: os
      .input(
        z.object({
          port: z
            .number()
            .int()
            .min(0)
            .max(65535)
            .optional()
            .describe(
              "The localhost port to listen on (default: any free one)",
            ),
          mind: mindOption,
        }),
      )
      .meta({
        description:
          "Hold this computer's one connection to a mind and serve it to local programs on localhost over capnweb, until Ctrl-C or a signal: for a service manager, or a terminal. Never signs in: run `iterate login` first",
      })
      .handler(async ({ input }) => {
        const daemon = await startDaemon({
          mind: await resolveMind(input.mind),
          // a daemon has nobody at a terminal: a sign-in that ended is said, and tried again
          connect: (address) => connectMind({ address, signIn: false }),
          endsAt: signInEndsAt,
          addressOf,
          version: packageVersionOf(),
          port: input.port,
        });
        process.once("SIGINT", daemon.stop);
        process.once("SIGTERM", daemon.stop);
        await daemon.stopped;
        // a socket of a mind that is still closing must not hold the process
        process.exit(0);
      }),
    start: os
      .input(
        z.object({
          port: z.number().int().min(0).max(65535).optional(),
          mind: mindOption,
        }),
      )
      .meta({
        description:
          "Start the daemon in the background, with its output in daemon.log of the CLI's config folder; the same on Linux and macOS",
      })
      .handler(async ({ input }) => {
        const running = await runningDaemon();
        if (running)
          return {
            already: true,
            pid: running.pid,
            port: running.port,
            mind: running.mind,
          };
        // the mind is read here, where a person sees the error of a profile that names none
        const mind = await resolveMind(input.mind);
        const log = join(CONFIG_DIR, "daemon.log");
        mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
        const out = openSync(log, "a", 0o600);
        const child = spawn(
          process.execPath,
          [
            // the file that runs now: the same CLI, whatever folder the daemon is in
            process.argv[1]!,
            "daemon",
            "run",
            "--mind",
            mind,
            ...(input.port === undefined ? [] : ["--port", String(input.port)]),
          ],
          { detached: true, stdio: ["ignore", out, out] },
        );
        child.unref();
        for (
          const giveUpAt = Date.now() + 15_000;
          Date.now() < giveUpAt;
          await sleep(100)
        ) {
          const file = readDaemonFile();
          if (file && file.pid === child.pid)
            return { pid: file.pid, port: file.port, mind, log };
          if (child.exitCode !== null) break;
        }
        throw new Error(`The daemon did not start: read ${log}.`);
      }),
    stop: os
      .input(z.object({}))
      .meta({ description: "Stop the daemon of this computer's user" })
      .handler(async () => {
        // only a daemon that answered with this pid gets the signal (daemon-client.ts)
        const running = await runningDaemon();
        if (!running) return { running: false };
        process.kill(running.pid, "SIGTERM");
        for (
          const giveUpAt = Date.now() + 10_000;
          Date.now() < giveUpAt;
          await sleep(100)
        )
          if (!(await runningDaemon())) return { stopped: running.pid };
        throw new Error(
          `The daemon (pid ${running.pid}) did not stop in 10 s.`,
        );
      }),
    status: os
      .input(z.object({}))
      .meta({
        default: true,
        description:
          "The daemon's minds and their connections, the local programs and their lends",
      })
      .handler(async () => {
        if (!(await runningDaemon()))
          return { running: false, file: DAEMON_FILE };
        using daemon = await connectDaemon({ name: "iterate daemon status" });
        return await daemon.status();
      }),
  },
  config: {
    get: os
      .input(z.object({}))
      .meta({
        default: true,
        description: "Show the profile in use, its mind and its sign-in",
      })
      .handler(async () => {
        const name = resolveConfigName(process.cwd());
        const config = readConfig(name);
        if (config instanceof Error)
          return { configPath: CONFIG_PATH, error: config.message };
        const session = config.mind
          ? readSession(mindApiUrlOf(config.mind))
          : null;
        return {
          configPath: CONFIG_PATH,
          profile: name,
          mind: config.mind,
          signedIn: session
            ? { issuer: session.issuer, expiresAt: session.expiresAt }
            : false,
        };
      }),
    list: os
      .input(z.object({}))
      .meta({ description: "List the profiles" })
      .handler(async () => {
        const configFile = readConfigFile();
        const current = resolveConfigName(process.cwd());
        return {
          profiles: Object.fromEntries(
            Object.entries(configFile.configs || {}).map(([name, config]) => [
              name,
              {
                mind: config.mind,
                active: name === current ? true : undefined,
              },
            ]),
          ),
          default: configFile.default,
        };
      }),
    set: os
      .input(
        z.object({
          name: z.string().describe("Profile name"),
          mind: z
            .string()
            .optional()
            .describe("The mind's address, e.g. example.com"),
          setDefault: z
            .boolean()
            .optional()
            .describe("Make it the default profile"),
          setWorkspace: z
            .boolean()
            .optional()
            .describe("Map the current folder to this profile"),
        }),
      )
      .meta({ description: "Create or change a profile" })
      .handler(async ({ input }) => {
        const configFile = readConfigFile();
        configFile.configs ||= {};
        configFile.configs[input.name] ||= {};
        if (input.mind)
          configFile.configs[input.name]!.mind = addressOf(input.mind);
        if (input.setDefault) configFile.default = input.name;
        if (input.setWorkspace) {
          configFile.workspaces ||= {};
          configFile.workspaces[process.cwd()] = input.name;
        }
        writeConfigFile(configFile);
        return {
          configPath: CONFIG_PATH,
          profile: configFile.configs[input.name],
        };
      }),
    use: os
      .input(
        z.object({
          name: z
            .string()
            .meta({ positional: true })
            .describe("Profile to make the default"),
        }),
      )
      .meta({ description: "Set the default profile" })
      .handler(async ({ input }) => {
        const configFile = readConfigFile();
        if (
          input.name !== DEFAULT_CONFIG_NAME &&
          !configFile.configs?.[input.name]
        )
          throw new Error(`Profile "${input.name}" not found.`);
        configFile.default = input.name;
        writeConfigFile(configFile);
        return { default: input.name };
      }),
  },
};

const PackageVersion = z.object({ version: z.string().min(1) });

/** Reads this CLI package's `version` from the nearest `package.json` above `fromUrl`
 *  (works identically from `tools/cli/src/cli.ts` and the built `dist/cli.mjs`). */
export function packageVersionOf(fromUrl: string = import.meta.url): string {
  for (let dir = dirname(fileURLToPath(fromUrl)); ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const parsed = PackageVersion.safeParse(
        JSON.parse(readFileSync(manifest, "utf8")),
      );
      if (parsed.success) return parsed.data.version;
    }
    const parent = dirname(dir);
    if (parent === dir) return "0.0.0";
  }
}

export const runCli = async () => {
  // the machine's own files, no sign-in and no flags of ours (fs.ts); a sandbox runs the same file alone
  if (process.argv[2] === "fs") {
    process.exitCode = await runFs(process.argv.slice(3), process);
    return;
  }
  // git's own helper (git.ts): git reads its stdout, so no flag of ours and no logger
  if (process.argv[2] === "git-credential") {
    process.exitCode = await runGitCredential(process.argv.slice(3));
    return;
  }
  configFlagOverride = consumeCliStringFlag("--config");
  process.argv.splice(2, Infinity, ...loginArgvOf(process.argv.slice(2)));
  if (process.argv.length === 2) process.argv.push("--help");
  if (process.argv.length === 3 && process.argv[2] === "-v")
    process.argv[2] = "--version";
  const cli = createCli({
    router: launcherProcedures,
    name: "iterate",
    version: packageVersionOf(),
    description:
      "The iterate CLI: sign in to a mind by its address, run itx scripts in it, and lend it what runs on this machine.",
  });
  // trpc-cli's built-in prompts ask for a missing input, but only a person at a terminal
  await cli.run({
    prompts: !isAgent && process.stdin.isTTY && process.stdout.isTTY,
    logger: yamlTableConsoleLogger,
  });
};

/** POSIX-shell-quoted: plain words bare, anything else single-quoted with `'` spelled `'\''`. */
export const shellCommand = (argv: string[]) =>
  argv
    .map((arg) =>
      /^[\w./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ");
