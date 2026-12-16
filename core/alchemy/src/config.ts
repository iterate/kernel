import * as v from "valibot";
// config.ts — THE ONE INPUT of the stack (./stack.ts): what `iterate deploy` learned from
// the person and from Cloudflare. A JSON file, named in ITERATE_MIND_CONFIG. No field is optional
// for a reason of history, and no variable of the environment changes what it means.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { domainOfOwnerEmailPattern, GadgetStorage, OwnerEmailPattern } from "iterate/mind-config";

const hostname = v.pipe(
  v.string(),
  v.toLowerCase(),
  v.regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "a hostname"),
);

const repoPath = v.pipe(v.string(), v.regex(/^\/repos\/[a-z0-9][a-z0-9-]*$/, "a repo path: /repos/<name>"));

export const MindConfig = v.pipe(v.strictObject({
    /** The mind's id: the SHA-256 of its signed genesis, 64 lowercase hex characters
     *  (iterate/mind-identity). `iterate deploy` signs the genesis before the deploy and posts it
     *  after: the stack does no identity cryptography. */
    mindId: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "a mind id: 64 lowercase hex characters")),
    /** Where the mind's control plane answers: its sign-in, its API and its MCP server. A zone of
     *  the mind, or one label under one. Every other hostname of the zones is the mind's own. */
    controlPlaneHostname: hostname,
    /** "simple": the mind has no key and no signed log (iterate/simple-identity). `mindId` is
     *  then the SHA-256 of `iterate-mind:<controlPlaneHostname>` (`simpleMindIdOf`), which a reader
     *  computes from the hostname, and `/.well-known/iterate` answers one unsigned document.
     *  Absent: the signed log (iterate/mind-identity). */
    identity: v.optional(v.picklist(["simple"])),
    /** The mind's owners, each by email address: a member from the first deploy, who signs in
     *  with a code mailed to that address and then adds a passkey. An owner may remove another
     *  member's passkeys. Members added later are in the mind, not here. */
    ownerEmails: v.pipe(v.array(v.pipe(v.string(), v.email(), v.toLowerCase())), v.minLength(1)),
    /** MORE OWNERS, BY PATTERN: each `*@<domain>` makes every address at exactly that domain an
     *  owner, with all that an owner may do (iterate/mind-config `isOwnerEmail`). Such a person
     *  proves the address through Cloudflare Access, as any owner does, and then adds a passkey:
     *  so whoever holds a mailbox at the domain, or runs its mail, can become an owner. Name a
     *  domain only when its mail is the company's own. A person who left keeps the passkey they
     *  added: an owner's block of that address on `/members` ends that one person
     *  (core/auth-worker/src/members.ts `isMember`). Absent: no pattern. */
    ownerEmailPatterns: v.optional(v.array(v.pipe(v.string(), v.check(value => v.is(OwnerEmailPattern, value))))),
    /** A DEV MIND, for tests: an owner's proof of their address through Cloudflare Access signs
     *  them in, with no passkey (core/auth-worker/src/dev-mind.ts). It holds on a mind where no
     *  passkey was ever added, so it is for a new mind: on a mind in use it opens nothing, and the
     *  mind stays as it was. Absent: every owner adds a passkey. */
    devMind: v.optional(v.literal(true)),
    /** The method of the config worker's class that answers the mind's part of its own MCP
     *  server (iterate/mind-config `mcpTarget`): "mcp" in the default config. Absent: the
     *  platform's defaults answer. */
    mcpTarget: v.optional(v.string()),
    /** Where the mind Worker runs: in the stack, or elsewhere, connecting in through the
     *  boundary. */
    topology: v.picklist(["full-cloudflare", "external-mind-connects-into-cloudflare-boundary"]),
    /** THE REPOS THAT A DEPLOY NAMES FOR THE MIND, each directly under `/repos`: the kernel's
     *  and the one that holds the mind's code. At its first wake the mind makes each one that it
     *  does not have yet: one with an `origin` is cloned from that public git URL, with its
     *  history, and one whose `origin` is null is made empty and gets its first commit by a
     *  push. The mind's other repos are named by the entry repo's own package.json, and the mind
     *  clones those at its birth from beside the entry repo's origin; a repo that is listed here
     *  is made as this list says, whatever that file says of it. A later deploy never
     *  touches a repo that exists. The stack also asks Cloudflare to tell the mind of every push
     *  to one of the repos listed here; a push to any other reaches the mind through its own git
     *  app, which says so. */
    repos: v.pipe(v.array(v.strictObject({
          path: repoPath,
          origin: v.nullable(v.pipe(v.string(), v.url())),
          /** What of `origin` the mind clones as its own `main`, when not the origin's `main`: a
           *  branch as its ref (`refs/heads/<branch>`), or one commit by its whole id. */
          ref: v.optional(v.pipe(v.string(), v.regex(/^(refs\/heads\/\S+|[a-f0-9]{40})$/))),
        })), v.minLength(1)),
    /** THE MIND'S CODE: `module` of the repo `repo`, one of `repos`, answers every request, mail
     *  and event. It names a file of another repo as `@repos/<repo>/<path>`. */
    entry: v.strictObject({ repo: repoPath, module: v.pipe(v.string(), v.minLength(1)) }),
    /** Facets attached to every context of the mind as shared-loaderId facets of `itx.config`. */
    contextFacets: v.optional(v.array(v.strictObject({
          name: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/)),
          mainModule: v.pipe(v.string(), v.minLength(1)),
          className: v.pipe(v.string(), v.minLength(1)),
          consumes: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
          replace: v.optional(v.boolean()),
        }))),
    gadgetStorage: v.optional(GadgetStorage),
    alchemy: v.strictObject({
      /** The Alchemy stage, and the middle of every resource's name: `iterate-<stageName>-auth`.
       *  `iterate deploy` infers it from the first zone. At most 32 characters: the state store's
       *  name, `iterate-<stageName>-state`, may have 54. */
      stageName: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/, "lower case, digits and -, at most 32")),
    }),
    cloudflare: v.strictObject({
      accountId: v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/, "a Cloudflare account id: 32 hex characters")),
      /** The zones the mind takes, each whole: its sites, its mail. `sub.example.com` when that
       *  is a zone of its own. Nothing else may use them. */
      zones: v.pipe(v.array(hostname), v.minLength(1)),
      /** An image in the account's registry that sandboxes start. Absent: Cloudflare's own small
       *  image. Only iterate's own mind sets it. */
      containerImage: v.optional(v.pipe(v.string(), v.minLength(1))),
      /** THE STACK'S EGRESS GATEWAY: a Worker of this account, by name. The vault and the
       *  boundary get it as `EGRESS_GATEWAY` and send through its fetch, with no other way out
       *  (iterate/lib `fetchLeavingTheStack`), each request with its secret in. So whoever deploys
       *  names it, and nothing in a mind can. One gateway Worker serves one stack.
       *    - THROUGH IT: what a mind sends by `itx.fetch` to a host outside its zones (a script,
       *      an agent, loaded code, a sandbox), with a secret or without; a secret's token
       *      refresh and its exchange code; a request signed for another mind.
       *    - NOT THROUGH IT: the vault's calls to an iterate Cloud; the auth, mind and telemetry
       *      Workers' own fetches (other minds' identity, module downloads, Git, Cloudflare's
       *      API); the managed bindings (AI, Browser, Images, mail).
       *  Absent: no binding, and the platform's fetch sends. */
      egressGatewayWorker: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
    /** A standing forward by the stack, alongside any standing `email/forwards-set` event written by
     *  the mind's config on `/integrations/email`. Absent: `email/forwards-set` alone decides where
     *  inbound mail is forwarded. `forwardTo` must be a verified destination address of the account's
     *  Email Routing, confirmed once by the link Cloudflare mails to it. */
    mail: v.optional(v.strictObject({ forwardTo: v.pipe(v.string(), v.email()) })),
    /** THE MIND'S TELEMETRY in Cloudflare's own store. `traceSampling` is the share of requests
     *  whose trace Cloudflare keeps, for every Worker of the stack, from 0 (no trace) to 1 (each
     *  one): the head sampling rate of Workers traces
     *  (https://developers.cloudflare.com/workers/observability/traces/). Log lines are always
     *  kept whole. Absent: 1, every trace. `iterate deploy --trace-sampling` sets it. */
    telemetry: v.optional(v.strictObject({ traceSampling: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)) })),
  }), v.forward(v.check(({ topology, mindId, gadgetStorage }) =>
      gadgetStorage ? gadgetStorage.mindId === mindId : topology !== "full-cloudflare",
      "hosted minds require a verified gadget storage inventory for this mind before cutover",
    ), ["gadgetStorage"]), v.forward(v.check(({ identity, mindId, controlPlaneHostname }) =>
      identity !== "simple" ||
      mindId === createHash("sha256").update(`iterate-mind:${controlPlaneHostname}`).digest("hex"), "a simple mind's id is the SHA-256 of `iterate-mind:<controlPlaneHostname>` (iterate/simple-identity `simpleMindIdOf`)"), ["mindId"]), v.forward(v.check(({ controlPlaneHostname, cloudflare }) =>
      cloudflare.zones.some(
        (zone) =>
          controlPlaneHostname === zone ||
          controlPlaneHostname.split(".").slice(1).join(".") === zone,
      ), "a zone of the mind, or one label under one: Cloudflare's certificate for a zone covers the zone and *.<zone> alone, so a deeper name would get a route and no certificate"), ["controlPlaneHostname"]), v.forward(v.check(({ repos, entry }) => repos.some((repo) => repo.path === entry.repo), "one of repos: the mind cannot load code from a repo it is not born with"), ["entry", "repo"]), v.forward(v.check(({ ownerEmails, cloudflare }) =>
      ownerEmails.every((email) =>
        cloudflare.zones.every((zone) => !`.${email.split("@")[1]}`.endsWith(`.${zone}`)),
      ), "no address at a zone of the mind: the mind takes that mail"), ["ownerEmails"]), v.forward(v.check(({ ownerEmailPatterns, cloudflare }) =>
      (ownerEmailPatterns || []).every((pattern) =>
        cloudflare.zones.every(
          (zone) => !`.${domainOfOwnerEmailPattern(pattern)}`.endsWith(`.${zone}`),
        ),
      ), "no pattern at a zone of the mind: the mind takes that mail"), ["ownerEmailPatterns"]), v.forward(v.check(({ mail, cloudflare }) =>
      !mail ||
      cloudflare.zones.every(
        (zone) => !`.${mail.forwardTo.split("@")[1]}`.toLowerCase().endsWith(`.${zone}`),
      ), "not an address at a zone of the mind: its mail comes to the mind, so the forward would come back"), ["mail", "forwardTo"]));
export type MindConfig = v.InferOutput<typeof MindConfig>;

// Both are literal JSON bindings. Compare the stack's previous props at plan time,
// including a half-finished rollout where only one Worker has received its pins.
export function checkGadgetStorage(
  worker: string,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): void {
  const key = worker === "Mind" ? "ITERATE" : worker === "Boundary" ? "DEPLOY_CONFIG" : undefined;
  if (!key || before?.[key] === undefined) return;
  const read = (text: unknown) => {
    if (typeof text !== "string") throw new Error(`Cannot verify ${worker} gadget storage`);
    return JSON.parse(text) as { mindId?: string; gadgetStorage?: GadgetStorage };
  };
  const old = read(before[key]);
  const next = read(after?.[key]);
  if (old.mindId && old.mindId !== next.mindId)
    throw new Error(`Cannot change the deployed mind ID of ${worker}`);
  if (old.gadgetStorage !== undefined && !isDeepStrictEqual(old.gadgetStorage, next.gadgetStorage))
    throw new Error(`Cannot change the gadget storage inventory pinned by ${worker}`);
}

/** The config of this deploy, from the JSON file that ITERATE_MIND_CONFIG names. */
export function loadMindConfig(): MindConfig {
  const file = process.env.ITERATE_MIND_CONFIG;
  if (!file) throw new Error("ITERATE_MIND_CONFIG names no file: the stack has one input, its config");
  return v.parse(MindConfig, JSON.parse(readFileSync(file, "utf8")));
}

/** Every name the stack gives a resource of the account. */
export const namesOf = ({ alchemy }: { alchemy: { stageName: string } }) => {
  const prefix = `iterate-${alchemy.stageName}`;
  return {
    state: `${prefix}-state`,
    auth: `${prefix}-auth`,
    authDb: `${prefix}-auth-db`,
    authKv: `${prefix}-auth-kv`,
    secrets: `${prefix}-secrets`,
    realtimeSfu: `${prefix}-realtime-sfu`,
    turnKey: `${prefix}-turn`,
    mind: `${prefix}-mind`,
    mindKv: `${prefix}-mind-kv`,
    files: `${prefix}-files`,
    repos: `${prefix}-repos`,
    boundary: `${prefix}-boundary`,
    cloudflareEvents: `${prefix}-events`,
    telemetry: `${prefix}-telemetry`,
    telemetryBucket: `${prefix}-telemetry`,
    // Analytics Engine and Pipelines take no `-` in a name
    telemetryMetrics: `${prefix.replaceAll("-", "_")}_metrics`,
    telemetryTables: `${prefix.replaceAll("-", "_")}_telemetry`,
  };
};
