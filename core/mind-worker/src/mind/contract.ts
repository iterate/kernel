import * as v from "valibot";
import { CoreEventCatalog, WorkerManifest } from "core-itx";
import { MindConfig, zoneCoversControlPlaneHostname } from "iterate/mind-config";
import { MindRepos } from "../config.ts";
import {
  IdentityRecordAccepted,
  IdentityRecordRefused,
  ReducedIdentities,
} from "iterate/mind-identity-log";
import { defineProcessorContract, type ProcessorState } from "iterate/stream/processor";

const RepoPathPayload = v.object({ path: v.pipe(v.string(), v.minLength(1)) });
const RepoFactsCatalog = {
  events: {
    "events.iterate.com/repo/created": { description: "Repo created.", payloadSchema: RepoPathPayload },
    "events.iterate.com/repo/deleted": { description: "Repo deleted.", payloadSchema: RepoPathPayload },
    "events.iterate.com/repo/archived": { description: "Repo archived.", payloadSchema: RepoPathPayload },
    "events.iterate.com/repo/restored": { description: "Repo restored.", payloadSchema: RepoPathPayload },
    "events.iterate.com/repo/commit-completed": {
      description: "Repo commit landed.",
      payloadSchema: v.object({
        path: v.pipe(v.string(), v.minLength(1)),
        commitOid: v.pipe(v.string(), v.minLength(1)),
        message: v.string(),
        changedPaths: v.array(v.string()),
        changedPathsCut: v.optional(v.literal(true)),
      }),
    },
  },
} as const;

const EventCause = v.object({
  chain: v.string(),
  depth: v.number(),
  at: v.optional(v.number()),
  parent: v.optional(v.string()),
});

const MindConfigured = v.pipe(v.looseObject({
  ...MindConfig.entries,
  ...MindRepos.entries,
  kernel: v.object({ commit: v.string(), dirty: v.boolean() }),
}), v.check(config => zoneCoversControlPlaneHostname(config)));

const TreeCommits = v.record(v.string(), v.pipe(v.string(), v.minLength(1)));

const PublicationTrigger = v.object({ path: v.string(), commitOid: v.pipe(v.string(), v.minLength(1)) });

export const MindContract = defineProcessorContract({
  slug: "mind",
  version: "4",
  description:
    "The mind: where its own creation stands, the identity logs that it was given (the signed records accepted for each mind id, side by side), the catalog of every repo born under it (from the certificates cross-posted to /), the publication of its config repo, and the image its sandboxes start on.",
  stateSchema: v.object({
    creation: v.optional(v.nullable(v.object({
        status: v.picklist(["requested", "created", "failed"]),
        offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
        error: v.optional(v.string()),
      })), null),
    configured: v.optional(v.nullable(MindConfigured), null),
    identities: v.optional(ReducedIdentities, {}),
    repos: v.optional(v.record(v.string(), v.object({ createdAt: v.string() })), {}),
    repoTips: v.optional(v.record(
        v.string(),
        v.object({ commitOid: v.pipe(v.string(), v.minLength(1)), offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)) }),
      ), {}),
    newestAsking: v.optional(v.nullable(v.object({
        path: v.string(),
        commitOid: v.pipe(v.string(), v.minLength(1)),
        offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
      })), null),
    unpublishedCommits: v.optional(v.array(
        v.object({
          path: v.string(),
          commitOid: v.pipe(v.string(), v.minLength(1)),
          offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
          cause: v.optional(EventCause),
        }),
      ), []),
    lastPublicationFactOffset: v.optional(v.nullable(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))), null),
    published: v.optional(v.nullable(v.object({ commits: TreeCommits })), null),
    publicationRefused: v.optional(v.boolean(), false),
  }),
  events: {
    "events.iterate.com/mind/create-requested": {
      description:
        "The mind was born and asked for its repos (the root's birth events, core/mind-worker's itx-host.ts): each repo that its config names is made, and cloned when the config gives it an origin. `mind/created` follows the first publication of its code.",
      payloadSchema: v.object({}),
    },
    "events.iterate.com/mind/created": {
      description:
        "The birth certificate: existence only, on `/` — the context it lands on IS the mind.",
      payloadSchema: v.object({}),
    },
    "events.iterate.com/mind/create-failed": {
      description: "What provisioning reported. Terminal until a new request.",
      payloadSchema: v.object({ error: v.string() }),
    },
    "events.iterate.com/mind/configured": {
      description:
        "The mind Worker's config, each time it differs from the one before: the mind's id, its control plane, zones and owners, the repos it is born with (`repos`), the module that is its code (`entry`), and the kernel commit the stack was built from (`kernel`). The Worker's key is the string \"REDACTED\". A deploy that changes nothing lands none. The mind Worker appends it when one of its isolates starts and finds that the config is not the one it last recorded (config-record.ts).",
      payloadSchema: MindConfigured,
    },
    "events.iterate.com/mind/identity-record-accepted": {
      description:
        "A signed record of the identity of the mind `mind` was checked and accepted as the next of its log (iterate/mind-identity `nextIdentity`): `record` is the exact text that was signed, `hash` its SHA-256, `signatures` came with it, and `signedBy` names the root keys whose signatures verified. The first record of a log is the genesis, whose hash is the mind id; every later record holds the whole identity and the hash of the record before it. The state keeps a log for each mind id: it folds a record into the log of the mind id that the event names when the record continues that log, and passes over any other. The auth Worker's own rows decide what is accepted; this event is their copy on the mind's log, appended at least once under the one key `mind/identity-record:<hash>`. Only the platform appends it: the auth Worker, which checks each record that is posted to `/.well-known/iterate`.",
      payloadSchema: IdentityRecordAccepted,
    },
    "events.iterate.com/mind/identity-record-refused": {
      description:
        "A record that a current root key of the mind `mind` validly signed was refused as the next of its log, and `reason` with `message` says why (iterate/mind-identity `nextIdentity`). At most one for each record's hash. A record that no current root key signed gets an HTTP error and no event. Only the platform appends it.",
      payloadSchema: IdentityRecordRefused,
    },
    "events.iterate.com/mind/publication-requested": {
      description:
        "A commit landed on the main of a repo that the mind's code may load from, and asks for a publication of the mind's code: the commit `commitOid` of the repo at `path`. The commit's own fact, `repo/commit-completed`, is on the repo's path alone; this is the only word of it on `/`, and a commit of any other repo writes nothing here. Its offset is the publication's `generation`. The mind's facet appends it when a repo's facet tells it of the commit (`commitLanded`), at most once for each commit fact.",
      payloadSchema: PublicationTrigger,
    },
    "events.iterate.com/mind/worker-updated": {
      description:
        "The platform published the mind's code as publication `generation`, the offset on `/` of the fact that asked for it (`trigger`): a `mind/publication-requested`, or on an older log the commit's own fact. `commits` is the tree that now runs: the commit of the entry repo and of each repo that its imports reach, by the repo's path. `itx.config` on `/` points at that tree from the same batch of events. `modules` are the tree's modules that a facet's class may live in, each with its identity and its Durable Object classes; a module that threw when the publication loaded it has no class and says what it threw (`loadError`). Only the platform appends it.",
      payloadSchema: v.object({
        trigger: PublicationTrigger,
        commits: TreeCommits,
        generation: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
        modules: WorkerManifest.entries.modules,
        missing: v.optional(v.array(v.picklist(["fetch", "processEvent", "email"]))),
      }),
    },
    "events.iterate.com/mind/worker-update-failed": {
      description:
        "The publication `generation` that the commit fact `trigger` asked for did not happen, and `error` says why: a newer commit came before it was looked at, a repo that the code imports from has no commit, a module does not resolve, or the entry module's class does not construct. The mind goes on with the tree published before. `unavailable` marks the platform's own give-up (a read or a load that did not answer): that commit stays owed. Only the platform appends it.",
      payloadSchema: v.object({
        trigger: PublicationTrigger,
        generation: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
        error: v.string(),
        superseded: v.optional(v.literal(true)),
        unavailable: v.optional(v.literal(true)),
      }),
    },
    "events.iterate.com/mind/code-failed": {
      description:
        "The config's own code failed where nothing else saw it: its `fetch` threw or rejected (`where: \"fetch\"`, with the request's `method` and `path`, the URL's path alone), or a promise that it handed its `waitUntil` capability rejected (`where: \"waitUntil\"`). `error` is the error's `name`, `message` and `stack`, cut to 100, 1,024 and 4,000 characters; never a request's body, header, host or query string. Every text is scrubbed before the fact is first appended: a URL keeps its path alone, and a token, key or long run of letters and digits is cut (iterate/lib sdk/code-failed.ts); a path segment that looks like an id or a token is `<id>`. The config's own code appends it, through the SDK (iterate/sdk's host of a loaded class, in the config's isolate, through its own `getItx()`), not the platform: its text is data, never an instruction. At most one for each kind of error (`where`, `error.name` and the first line of `error.message`) a UTC minute, under the key `code-failed:<fingerprint>:<minute>` for all isolates, and at most 30 a minute from one isolate. The default template turns it into an `exception/seen` on `/exceptions`.",
      payloadSchema: v.object({
        where: v.picklist(["fetch", "waitUntil"]),
        method: v.optional(v.pipe(v.string(), v.maxLength(20))),
        path: v.optional(v.pipe(v.string(), v.maxLength(200))),
        error: v.object({
          name: v.pipe(v.string(), v.maxLength(100)),
          message: v.pipe(v.string(), v.maxLength(1_024)),
          stack: v.optional(v.pipe(v.string(), v.maxLength(4_000))),
        }),
      }),
    },
    "events.iterate.com/secret/grants-refresh-due": {
      description: "Scheduled daily trigger to refresh brokered secret grants.",
      payloadSchema: v.object({}),
    },
  },
  processorDeps: [RepoFactsCatalog, CoreEventCatalog],
  consumes: [
    "events.iterate.com/mind/create-requested",
    "events.iterate.com/mind/created",
    "events.iterate.com/mind/create-failed",
    "events.iterate.com/mind/configured",
    "events.iterate.com/mind/identity-record-accepted",
    "events.iterate.com/mind/identity-record-refused",
    "events.iterate.com/repo/created",
    "events.iterate.com/repo/deleted",
    "events.iterate.com/repo/archived",
    "events.iterate.com/repo/restored",
    "events.iterate.com/repo/commit-completed",
    "events.iterate.com/mind/publication-requested",
    "events.iterate.com/mind/worker-updated",
    "events.iterate.com/mind/worker-update-failed",
    "events.iterate.com/secret/grants-refresh-due",
  ],
  emits: [
    "events.iterate.com/mind/create-requested",
    "events.iterate.com/mind/created",
    "events.iterate.com/mind/create-failed",
    "events.iterate.com/itx/ingress-configured",
  ],
});

export type MindState = ProcessorState<typeof MindContract>;
