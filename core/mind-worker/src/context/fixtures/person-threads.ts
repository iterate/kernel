// person-threads.ts — a person's view of one context and its threads (core/itx/src/
// person-context.ts, THE THREADS UNDER IT), run in workerd by ../person-threads.test.ts. One Worker
// that runs the kernel (core-itx) and ends two kinds of session in itself:
//   /member   a member's, as a page's `/itx` has it
//   /guest    a guest's view of `ROOM`, as the platform serves it after an app's answer
//             (`personItxSession`): `?threads=1` as the answer says threads, `?admits=<facet>` as
//             it names a facet
//   /request-view  a person's view of `ROOM` for one request (`personViewOfRequest`): a guest's,
//             or with `?as=member` a member's; `?admits=<facet>` as the app names one, and `?ended`
//             for a view asked after its request's time. It answers what the view did.
//   a first-party facet `roster` whose live state holds each person who joined with their address
//             (`Roster`): what a guest reads of a facet's live state.
//   a first-party facet `frame` whose state holds where each open widget was shown (`Frame`), as
//             /repos/stdlib frame-facet.ts has it: what a guest's follow of a repo asks.
// The host says which contexts were born (`/born`): the kernel asks it for the birth events of
// each one, in the batch of its birth record.
import { WorkerEntrypoint } from "cloudflare:workers";
import { defineItxHost, serveSession, type ItxEntrypointScope } from "core-itx";
import { errorCode } from "iterate/lib";
import { StreamProcessorDurableObject, type ItxEntrypointService } from "iterate/sdk";
import { defineProcessorContract } from "iterate/stream/contract";
import { type ReduceArgs, StreamProcessor } from "iterate/stream/processor";
import { z } from "zod";
import { personItxSession, personViewOfRequest } from "../../../../itx/src/person-context.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

const ROOM = "/rooms/a";
const HOST = "https://meet.example";

// every context of the fixture runs in this isolate
const born: string[] = [];

// The mind's key-value strings and repos, as the mind's own host has the two roots
// (core/mind-worker/src/itx-host.ts `kv`, library.ts `repos`): what a person's view reads of them.
const KV: Record<string, string> = {
  "agent-kinds": JSON.stringify({ agent: "agent-kinds/agent.ts" }),
  "a-licence-key": "a key of the fixture's",
};
const REPOS: Record<string, Record<string, string>> = {
  "/repos/config": {
    "agent-kinds/agent.ts":
      'import { agentView } from "@repos/stdlib/agent-kinds/agent.view.ts";\nexport default { kind: "agent", view: agentView };\n',
    "worker.ts": "export default {};\n",
  },
  "/repos/stdlib": {
    "agent-kinds/agent.view.ts": "export function agentView() {}\n",
    "agent-kinds/agent.ts": "export default {};\n",
  },
  // an app that declares its own facet (`processors.enable(name, { repo, facet })`)
  "/repos/canvas": {
    "package.json": JSON.stringify({
      name: "@repos/canvas",
      iterate: {
        facets: {
          canvas: { className: "Canvas", mainModule: "canvas.ts", consumes: ["demo/never"] },
        },
      },
    }),
  },
};
// every repo of the fixture has one commit
const TIP = "aaaaabbbbbccccc111112222233333aaaaabbbbb";

const JOINED = "demo/joined";
type People = { people: Record<string, { actor: string; email: string }> };
const RosterContract = defineProcessorContract({
  slug: "roster",
  version: "1",
  description: "each person who joined, with their address",
  stateSchema: z.object({
    people: z.record(z.string(), z.object({ actor: z.string(), email: z.string() })).default({}),
  }),
  consumes: [JOINED],
  emits: [],
});
class RosterProcessor extends StreamProcessor<People> {
  readonly contract = RosterContract;
  override reduce({ event, state }: ReduceArgs<People>) {
    if (event.type !== JOINED) return undefined;
    const joined = event.payload as { actor: string; email: string };
    return { people: { ...state.people, [joined.actor]: joined } };
  }
}
export class Roster extends StreamProcessorDurableObject<
  People,
  { ITX?: ItxEntrypointService },
  ItxEntrypointScope
> {
  processor = new RosterProcessor();
}

const WIDGET_SHOWN = "events.iterate.com/agent-ui/widget-shown";
const WIDGET_CLOSED = "events.iterate.com/agent-ui/widget-closed";
type Widgets = { widgets: Record<string, { shown: number }> };
const FrameContract = defineProcessorContract({
  slug: "frame",
  version: "1",
  description: "where each open widget was shown",
  stateSchema: z.object({
    widgets: z.record(z.string(), z.object({ shown: z.number() })).default({}),
  }),
  consumes: [WIDGET_SHOWN, WIDGET_CLOSED],
  emits: [],
});
class FrameProcessor extends StreamProcessor<Widgets> {
  readonly contract = FrameContract;
  override reduce({ event, state }: ReduceArgs<Widgets>) {
    const { key } = event.payload as { key: string };
    if (event.type === WIDGET_SHOWN)
      return { widgets: { ...state.widgets, [key]: { shown: event.offset } } };
    if (event.type !== WIDGET_CLOSED) return undefined;
    const { [key]: _closed, ...widgets } = state.widgets;
    return { widgets };
  }
}
export class Frame extends StreamProcessorDurableObject<
  Widgets,
  { ITX?: ItxEntrypointService },
  ItxEntrypointScope
> {
  processor = new FrameProcessor();
}

defineItxHost({
  firstPartyFacets: { roster: { className: "Roster" }, frame: { className: "Frame" } },
  roots: {
    kv: {
      description: "the mind's strings",
      build: () => ({ get: (key: string) => KV[key] ?? null }),
    },
    // the mind's members, as the mind's own host has the root (core/mind-worker/src/itx-host.ts)
    members: {
      description: "the mind's members",
      build: () => ({
        list: () => [{ userId: member.principal.actor, email: member.principal.email }],
      }),
    },
    repos: {
      description: "the mind's repos",
      build: () => ({
        get: (repo: string) => ({
          tip: () => (REPOS[repo] ? TIP : null),
          readFile: (path: string, at?: { commitOid: string }) =>
            (!at || at.commitOid === TIP ? REPOS[repo]?.[path] : null) ?? null,
        }),
      }),
    },
  },
  signingSecret: async () => "the secret of a fixture",
  birthEvents: (path) => {
    born.push(path);
    return [];
  },
});

const member = {
  principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
  grant: "grant:member",
};
const guest = { userId: "user_guest_1", email: "", method: "guest", name: "Bob" };

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/born") return Response.json(born);
    if (pathname === "/member")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    if (pathname === "/guest")
      // the request as the boundary stamps a guest's upgrade from the app's own page
      return personItxSession({
        ctx: this.ctx,
        request: new Request(`${HOST}/itx`, {
          headers: {
            upgrade: "websocket",
            origin: HOST,
            "x-itx-person": JSON.stringify(guest),
            "x-itx-expires": String(Math.floor(Date.now() / 1000) + 3600),
          },
        }),
        path: ROOM,
        admits: searchParams.get("admits"),
        threads: searchParams.has("threads"),
      });
    if (pathname === "/request-view") {
      const asMember = searchParams.get("as") === "member";
      const outcome = (made: Promise<unknown>) =>
        made.then(
          (ok) => ({ ok }),
          (error: unknown) => ({ refused: errorCode(error) ?? String(error) }),
        );
      const made = await outcome(
        personViewOfRequest({
          ctx: this.ctx,
          visitor: {
            principal: asMember ? member.principal : null,
            person: asMember
              ? {
                  userId: member.principal.actor,
                  email: member.principal.email,
                  name: "member",
                  method: "passkey",
                }
              : (guest as never),
            appPage: "meet.example",
            endsAt: Date.now() + (searchParams.has("ended") ? -1 : 60_000),
          },
          path: ROOM,
          options: searchParams.has("admits") ? { admits: searchParams.get("admits") } : undefined,
        }),
      );
      if (!("ok" in made)) return Response.json({ made: made.refused });
      const view = made.ok as Awaited<ReturnType<typeof personViewOfRequest>>;
      const { pageName } = view.whoami();
      const read = await outcome(view.readEvents(0, 100));
      return Response.json({
        read:
          "ok" in read
            ? {
                types: (read.ok as { events: { type: string }[] }).events.map(({ type }) => type),
                addresses: JSON.stringify(read.ok).includes("@"),
              }
            : read,
        subscribe: await outcome(view.subscribe({ target: () => {} })),
        provide: await outcome(view.provide(`${pageName}.tab`, () => {})),
      });
    }
    return new Response("no such route", { status: 404 });
  }
}
