// person-threads.test.ts — a guest's socket on a context and its threads, in workerd
// (./fixtures/person-threads.ts): the real context's class, the catalog's own rows, and a client's
// capnweb session on `personItxSession`. ONE ADMISSION FOR THE CONTEXT AND ITS THREADS: `cd` to a
// thread answers the same view on the same socket, a thread that no reply started is refused and
// NOT MADE, a socket whose app did not say threads refuses a thread with words that say why, and
// the facet's no ends the socket, the thread's view with it.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const CREATED = "events.iterate.com/itx/created";
const ROOM = "/rooms/a";
// as ./fixtures/person-threads.ts has the member
const MEMBER_ACTOR = "usr_aaaaabbbbbccccc";
const MEMBER_EMAIL = "member@mind.example";

test(
  "a guest reads a born thread of their context on the same socket, and a thread that no reply started is refused and not made",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(ROOM).append({ type: "demo/said", payload: { n: 1 } });
    // a first reply is not the view's: here the member's append stands for the app's own
    await member.cd(`${ROOM}/t/1`).append({ type: "demo/replied", payload: { n: 2 } });

    const guest = session<View>(runtime, "/guest?threads=1").itx;
    expect(await typesAt(guest.cd(ROOM))).toContain("demo/said");
    // the catalog hears of the thread up to about a second after its first reply
    await until(() =>
      guest
        .cd(`${ROOM}/t/1`)
        .readEvents(0, 100)
        .then(
          () => true,
          () => false,
        ),
    );
    expect(await typesAt(guest.cd(`${ROOM}/t/1`))).toContain("demo/replied");
    // by a path relative to the context too, and the view is the thread's own
    expect(await typesAt(guest.cd("t/1"))).toContain("demo/replied");
    expect(await guest.cd(`${ROOM}/t/1`).whoami()).toMatchObject({ path: `${ROOM}/t/1` });
    // and its follow from an offset is taken there as in the context
    const replies: Event[] = [];
    await guest.cd(`${ROOM}/t/1`).subscribe({
      consumes: ["demo/replied"],
      afterOffset: 0,
      target: (events) => void replies.push(...(events as Event[])),
    });
    await member.cd(`${ROOM}/t/1`).append({ type: "demo/replied", payload: { n: 3 } });
    await until(() => replies.length > 0);
    expect(replies.map(({ payload }) => nOf(payload))).toEqual([3]);
    expect(JSON.stringify(replies)).not.toContain("@");

    // A THREAD THAT NO REPLY STARTED: every call is refused, and none makes its context
    const unborn = guest.cd(`${ROOM}/t/2`);
    await expect(unborn.readEvents(0, 100)).rejects.toThrow(/no such thread: \/rooms\/a\/t\/2/);
    await expect(unborn.subscriptions.list()).rejects.toThrow(/no such thread/);
    await expect(unborn.subscribe({ target: () => {} })).rejects.toThrow(/no such thread/);
    await expect(guest.agents.get(`${ROOM}/t/2`).message("hi")).rejects.toThrow(/no such thread/);
    // neither the bare `<path>/t`, which is no thread, nor a thread of a thread is reached
    await expect(guest.cd(`${ROOM}/t`).readEvents(0, 100)).rejects.toThrow(/alone, not/);
    await expect(guest.cd(`${ROOM}/t/1/t/3`).readEvents(0, 100)).rejects.toThrow(/alone, not/);
    // longer than a context's first summary takes to reach the catalog
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const born = (await get(runtime, "/born")) as string[];
    expect(born).toContain(`${ROOM}/t/1`);
    expect(born).not.toContain(`${ROOM}/t/2`);
    // `<path>/t` is there since the birth of `t/1`: a context's birth is said to the one above it
    expect(
      (await member.contexts.list({ under: `${ROOM}/t` })).map((row) => row.path).toSorted(),
    ).toEqual([`${ROOM}/t`, `${ROOM}/t/1`]);

    // A CONTEXT THAT A CALL MADE IS NO THREAD: a member's `whoami` of `t/3` is its birth (which
    // the count above would have seen for `t/2`), and it holds the kernel's own events alone. A
    // read makes none
    expect(await member.cd(`${ROOM}/t/3`).readEvents(0, 100)).toMatchObject({ events: [] });
    await member.cd(`${ROOM}/t/3`).whoami();
    const made = await member.cd(`${ROOM}/t/3`).readEvents(0, 100);
    expect(made.events.filter(({ type }) => type === CREATED)).toHaveLength(1);
    expect((await get(runtime, "/born")) as string[]).toContain(`${ROOM}/t/3`);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await expect(guest.cd(`${ROOM}/t/3`).readEvents(0, 100)).rejects.toThrow(/no such thread/);
    // and the guest's refused reads of `t/2` left it with no birth record: this call is its birth
    await member.cd(`${ROOM}/t/2`).whoami();
    const second = await member.cd(`${ROOM}/t/2`).readEvents(0, 100);
    expect(second.events.filter(({ type }) => type === CREATED)).toHaveLength(1);
    expect(second.events.every(({ type }) => type.startsWith("events.iterate.com/itx/"))).toBe(
      true,
    );
    expect(
      ((await get(runtime, "/born")) as string[]).filter((path) => path === `${ROOM}/t/2`),
    ).toHaveLength(1);
  },
);

test(
  "a socket whose app did not say threads refuses a thread with words that say why",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(`${ROOM}/t/1`).append({ type: "demo/replied", payload: { n: 2 } });
    const guest = session<View>(runtime, "/guest").itx;
    expect(await guest.cd(ROOM).whoami()).toMatchObject({ path: ROOM });
    await expect(guest.cd(`${ROOM}/t/1`).readEvents(0, 100)).rejects.toThrow(
      /reaches "\/rooms\/a" alone, not its thread "\/rooms\/a\/t\/1": the app's answer did not say that this socket reaches threads/,
    );
    await expect(guest.agents.get(`${ROOM}/t/1`).message("hi")).rejects.toThrow(
      /did not say that this socket reaches threads/,
    );
  },
);

// WHAT THE VIEW APPENDS: the types that a processor's row lists, and no other. The context's row
// is written as `processors.enable(name, { personAppends })` writes it, the thread's by that verb;
// the fixture loads no code, and neither row consumes what comes, so no facet starts.
test(
  "a guest appends what a processor's row of the context or of its thread lists, stamped as the guest, and nothing else",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(ROOM).append(frameRow([ARRANGED]));
    const guest = session<View>(runtime, "/guest?threads=1").itx;
    await guest.append({ type: ARRANGED, payload: { arrangement: "tiles" } });
    const [arranged] = (await member.cd(ROOM).readEvents(0, 100)).events.filter(
      ({ type }) => type === ARRANGED,
    );
    expect(arranged).toMatchObject({ payload: { arrangement: "tiles" } });
    // the stamp: on behalf of the guest, with no principal, as every write of the view
    expect(arranged!.source).not.toHaveProperty("principal");
    expect(arranged!.source).toMatchObject({
      onBehalfOf: { principal: { kind: "guest", name: "Bob" } },
    });
    for (const type of ["presence/status", LIVE])
      await expect(guest.append({ type, ephemeral: true, payload: { key: "k" } })).rejects.toThrow(
        /no processor's row of \/rooms\/a lets a person append/,
      );

    // A THREAD: what its context's rows list, and what its own rows list
    await member.cd(`${ROOM}/t/1`).append({ type: "demo/replied", payload: { n: 2 } });
    const thread = guest.cd(`${ROOM}/t/1`);
    await until(() =>
      thread.readEvents(0, 100).then(
        () => true,
        () => false,
      ),
    );
    await thread.append({ type: ARRANGED, payload: { arrangement: "canvas" } });
    await expect(thread.append({ type: LIVE, ephemeral: true })).rejects.toThrow(
      /no processor's row of \/rooms\/a\/t\/1/,
    );
    await member.cd(`${ROOM}/t/1`).processors.enable("activity", {
      source: { "worker.js": "export class Activity {}" },
      className: "Activity",
      consumes: ["demo/never"],
      personAppends: [LIVE],
    });
    expect(await member.cd(`${ROOM}/t/1`).processors.list()).toMatchObject([
      { name: "activity", personAppends: [LIVE] },
    ]);
    await thread.append({ type: LIVE, ephemeral: true, payload: { key: "k", doing: "typing" } });
    expect(await typesAt(thread)).toContain(ARRANGED);
  },
);

// WHOM THE PERSON MAY RING: every member of the mind, by an id and a name, never an address.
test(
  "a guest reads the mind's members as ringable, by an id and a name",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const guest = session<View>(runtime, "/guest?threads=1").itx;
    expect(await guest.ringable()).toEqual([{ actor: MEMBER_ACTOR, name: "member" }]);
    expect(JSON.stringify(await guest.ringable())).not.toContain("@");
  },
);

// A page reads the log and then follows from where its read ended (@iterate-com/stdlib ui/live
// `followContext`), and so does a reconnect from its cursor. The kernel pushes a lent callback what
// is committed from the lend on, to a member's page as well: what the log held before is the page's
// own `readEvents`, and nothing at or before the offset comes by the callback.
test(
  "a guest's subscribe with afterOffset gets the events after it and none before, read as a guest reads them",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx.cd(ROOM);
    for (const n of [1, 2, 3]) await member.append({ type: "demo/said", payload: { n } });
    const guest = session<View>(runtime, "/guest").itx.cd(ROOM);
    const said = async () =>
      (await guest.readEvents(0, 100)).events.filter(({ type }) => type === "demo/said");
    const last = (await said()).at(-1)!;
    expect(nOf(last.payload)).toBe(3);

    const heard: Event[] = [];
    await guest.subscribe({
      consumes: ["demo/said"],
      afterOffset: last.offset,
      target: (events) => void heard.push(...(events as Event[])),
    });
    await member.append({ type: "demo/said", payload: { n: 4 } });
    await member.append({ type: "demo/said", payload: { n: 5 } });
    await until(() => heard.some(({ payload }) => nOf(payload) === 5));
    expect(heard.map(({ payload }) => nOf(payload))).toEqual([4, 5]);
    expect(heard.every(({ offset }) => offset! > last.offset!)).toBe(true);
    // the batch is read as the guest's own `readEvents` reads it: who said it, and no address
    expect(heard).toEqual((await said()).slice(3));
    expect(JSON.stringify(heard)).toContain(MEMBER_ACTOR);
    expect(JSON.stringify(heard)).not.toContain("@");
    const asAMemberReads = (await member.readEvents(0, 100)).events;
    expect(JSON.stringify(asAMemberReads)).toContain(MEMBER_EMAIL);

    // AN OFFSET BEFORE THE LOG'S END: what lies between is the page's own read, not the callback's
    const fromTheStart: Event[] = [];
    await guest.subscribe({
      consumes: ["demo/said"],
      afterOffset: 0,
      target: (events) => void fromTheStart.push(...(events as Event[])),
    });
    await member.append({ type: "demo/said", payload: { n: 6 } });
    await until(() => fromTheStart.some(({ payload }) => nOf(payload) === 6));
    expect(fromTheStart.map(({ payload }) => nOf(payload))).toEqual([6]);

    // the other keys of the kernel's own `subscribe` stay refused, each with the keys that are taken
    for (const more of [{ ordered: false }, { filter: "true" }])
      await expect(guest.subscribe({ ...more, target: () => {} } as never)).rejects.toThrow(
        /subscribe\(\{ consumes\?, afterOffset\?, target \}\)/,
      );
  },
);

// The UI library's feed of an agent finds the view of the agent's kind by these reads
// (/repos/stdlib ui/react/agent-kind-view/kinds.ts): a guest's socket answers them by the names that
// a member's `itx` has, so no page wraps the socket to answer them from a route of its app.
test(
  "a guest reads the kinds' table, a kind's file and the view module that it imports, and no other key or file of the mind",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const guest = session<View>(runtime, "/guest").itx;
    expect(JSON.parse((await guest.kv.get("agent-kinds"))!)).toEqual({
      agent: "agent-kinds/agent.ts",
    });
    await expect(guest.kv.get("a-licence-key")).rejects.toThrow(/reads "agent-kinds" alone/);

    const config = guest.repos.get("/repos/config");
    const stdlib = guest.repos.get("/repos/stdlib");
    expect(await config.readFile("agent-kinds/agent.ts")).toContain("agentView");
    expect(await stdlib.readFile("agent-kinds/agent.view.ts")).toContain("function agentView");
    await expect(config.readFile("worker.ts")).rejects.toThrow(
      /not "worker.ts" of "\/repos\/config"/,
    );
    await expect(stdlib.readFile("agent-kinds/agent.ts")).rejects.toThrow(/a kind's file/);
    // the same reads from the view that `cd` answers, which is the context's own
    expect(await guest.cd(ROOM).kv.get("agent-kinds")).toContain("agent-kinds/agent.ts");
    // the fixture hosts no facet: the read reaches the kernel, whose answer that is
    await expect(guest.facets.get("widgets").snapshot()).rejects.toThrow(/widgets/);
  },
);

test(
  "an app's repo declares its own facet, and processors.enable(name, { repo, facet }) writes the row from that declaration",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    const room = member.cd(ROOM);
    await room.processors.enable("canvas", { repo: "/repos/canvas", facet: "canvas" });
    const tip = "aaaaabbbbbccccc111112222233333aaaaabbbbb";
    expect(await room.processors.list()).toEqual([
      expect.objectContaining({
        name: "canvas",
        consumes: ["demo/never"],
        hostedFacet: {
          name: "canvas",
          className: "Canvas",
          mainModule: "canvas.ts",
          cacheKey: `/repos/canvas@${tip}`,
          restarts: 0,
        },
      }),
    ]);
    // the same declaration at the same commit again appends nothing
    const before = (await room.readEvents(0, 100)).events.length;
    await room.processors.enable("canvas", { repo: "/repos/canvas", facet: "canvas" });
    expect((await room.readEvents(0, 100)).events).toHaveLength(before);
    await expect(
      room.processors.enable("canvas", { repo: "/repos/config", facet: "canvas" }),
    ).rejects.toThrow(/package\.json of \/repos\/config at .* declares no "iterate"/);
  },
);

// The facet that the app named is one that the context has not got: before a first yes that is a
// no (core/itx/src/person-context.ts `admissionOf`). What a facet's yes lets through is shown
// in-process (core/itx/src/person-context.test.ts): this fixture loads no code.
test(
  "the facet's no ends the guest's socket, the view of a thread with it",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(`${ROOM}/t/1`).append({ type: "demo/replied", payload: { n: 2 } });
    const { itx: guest, closed } = session<View>(runtime, "/guest?threads=1&admits=gone");
    const thread = guest.cd(`${ROOM}/t/1`);
    await until(() =>
      thread.readEvents(0, 100).then(
        () => true,
        () => false,
      ),
    );
    // a write in the thread asks the context's own facet, as a write in the context does
    await expect(guest.agents.get(`${ROOM}/t/1`).message("hi")).rejects.toThrow(
      /your access to this context ended/,
    );
    // the socket asks on its traffic, 5 s after it opened at the earliest
    await new Promise((resolve) => setTimeout(resolve, 5_200));
    void thread.readEvents(0, 100).catch(() => {});
    expect(await closed).toEqual({ code: 1008, reason: "your access to this context ended" });
    await expect(thread.readEvents(0, 100)).rejects.toThrow();
  },
);

// A PERSON'S VIEW FOR ONE REQUEST (iterate/sdk `getPersonItx`): the socket's view, read over
// HTTP. It reads as the person reads, holds nothing live, and asks the facet that the app names
// before its first call, reads among them.
test(
  "a person's view for one request reads as the person reads, subscribes to nothing and lends nothing, and is refused when the facet the app names does not admit them or its time ended",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(ROOM).append({ type: "demo/said", payload: { n: 1 } });
    const asked = async (query: string) =>
      (await runtime.dispatchFetch(`http://mind.example/request-view${query}`)).json();
    const noLive = { refused: "NOT_A_METHOD" };
    expect(await asked("")).toMatchObject({
      read: { types: expect.arrayContaining(["demo/said"]), addresses: false },
      subscribe: noLive,
      provide: noLive,
    });
    // a member reads every address, as in their own session
    expect(await asked("?as=member")).toMatchObject({ read: { addresses: true } });
    // a facet that does not answer yes refuses the read itself, not only a write
    expect(await asked("?admits=nobody")).toMatchObject({ read: { refused: "FORBIDDEN" } });
    // and a member is never asked
    expect(await asked("?as=member&admits=nobody")).toMatchObject({ read: { addresses: true } });
    expect(await asked("?ended")).toEqual({ made: "FORBIDDEN" });
  },
);

// A FACET'S LIVE STATE (core/itx/src/person-context.ts `asAPersonReads`): its seed is read as the
// guest reads it, and so is what changed since a revision. A patch made against the whole state
// that writes an address comes with no patch, and the page reads the seed again.
test(
  "a guest reads a facet's live state and what changed in it since a revision, with no address in either",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx.cd(ROOM);
    await member.append({ type: JOINED, payload: { actor: "user_ada", email: "ada@example.com" } });
    const guest = session<View>(runtime, "/guest").itx;
    const seed = (await guest.invoke("itx.facets.get('roster').liveSnapshot()")) as {
      rev: number;
      state: unknown;
    };
    expect(seed.state).toEqual({ people: { user_ada: { actor: "user_ada", name: "ada" } } });

    await member.append({ type: JOINED, payload: { actor: "user_ada", email: "ada@new.example" } });
    const changes = await guest.invoke(`itx.facets.get('roster').liveChangesSince(${seed.rev})`);
    expect(JSON.stringify(changes)).not.toContain("@");
    expect(changes).toEqual({ rev: expect.any(Number), from: seed.rev, patch: null });
    // the member reads the patch itself
    expect(await member.facets.get("roster").liveChangesSince(seed.rev)).toMatchObject({
      from: seed.rev,
      patch: [{ op: "replace", path: "/people/user_ada/email" }],
    });
  },
);

// A PAGE'S NAME is the person's id, never their address: every caller of the context reads the
// names of its lends (core/itx/src/page-name.ts). A member's page lends under what its own
// `whoami()` answers, as @iterate-com/stdlib `startPage` does.
test(
  "a guest reads a member's page lend, in rpcStubs.list and on the log, with no address of the member",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    const { pageName } = await member.whoami();
    expect(pageName).toBe(`itx.page.${MEMBER_ACTOR}`);
    await member.cd(ROOM).provide(`${pageName}.t1`, () => "the page", { onlyFromItself: true });
    const guest = session<View>(runtime, "/guest").itx;
    const lends = await guest.rpcStubs.list();
    expect(JSON.stringify(lends)).toContain(`itx.page.${MEMBER_ACTOR}.t1`);
    const log = await guest.readEvents(0, 100);
    expect(JSON.stringify(log)).toContain(`itx.page.${MEMBER_ACTOR}.t1`);
    for (const read of [lends, log]) {
      expect(JSON.stringify(read)).not.toContain("@");
      expect(JSON.stringify(read)).not.toContain("member_mind_example");
    }
  },
);

// WHAT A FRAME DRAWS (core/itx/src/person-context.ts): a guest follows the commit facts of a repo
// whose file the context's frame draws, live, and nothing else of any repo.
test(
  "a guest follows the commit facts of a repo whose file the frame draws, and of no other repo, no other type and not after the widget closed",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    await member.cd(ROOM).append({
      type: "events.iterate.com/agent-ui/widget-shown",
      payload: { key: "w", src: "/repos/demo/widgets/w.html" },
    });
    const guest = session<View>(runtime, "/guest").itx;
    const commits: Event[] = [];
    const follow = (repo: string, consumes = [COMMIT_COMPLETED]) =>
      guest
        .cd(repo)
        .subscribe({ consumes, target: (events) => void commits.push(...(events as Event[])) });
    // the frame's state takes the widget a moment after its fact
    await until(() =>
      follow("/repos/demo").then(
        () => true,
        () => false,
      ),
    );
    await member.cd("/repos/demo").append({ type: "demo/said", payload: { n: 1 } });
    await member.cd("/repos/demo").append({ type: COMMIT_COMPLETED, payload: { n: 2 } });
    await until(() => commits.length > 0);
    expect(commits.map(({ type, payload }) => [type, nOf(payload)])).toEqual([
      [COMMIT_COMPLETED, 2],
    ]);

    await expect(follow("/repos/other")).rejects.toThrow(/draws none of "\/repos\/other"/);
    await expect(follow("/repos/demo", ["*"])).rejects.toThrow(/commit-completed" of a repo alone/);
    await expect((guest.cd("/repos/demo") as unknown as View).readEvents(0, 100)).rejects.toThrow();
    await expect(guest.cd("/repos/demo").append({ type: COMMIT_COMPLETED })).rejects.toThrow();

    await member
      .cd(ROOM)
      .append({ type: "events.iterate.com/agent-ui/widget-closed", payload: { key: "w" } });
    await until(() =>
      follow("/repos/demo").then(
        () => false,
        () => true,
      ),
    );
  },
);

const COMMIT_COMPLETED = "events.iterate.com/repo/commit-completed";
type Event = {
  type: string;
  payload?: unknown;
  offset?: number;
  ephemeral?: boolean;
  source?: unknown;
};
const ARRANGED = "events.iterate.com/frame/arranged";
const LIVE = "events.iterate.com/activity/live";
const JOINED = "demo/joined";
/** A processor's row that lets a person append `personAppends`, and consumes nothing that comes. */
const frameRow = (personAppends: string[]) => ({
  type: "events.iterate.com/itx/subscription-configured",
  payload: {
    name: "layout",
    target: [
      "itx",
      "builtins",
      "facets",
      ["get", "layout", { source: { "worker.js": "export class Layout {}" }, className: "Layout" }],
      "processEventBatch",
    ],
    consumes: ["demo/never"],
    personAppends,
  },
});
const nOf = (payload: unknown) => (payload as { n?: number } | undefined)?.n;
type Member = {
  cd(path: string): Member;
  whoami(): Promise<{ pageName?: string }>;
  provide(name: string, target: unknown, options: { onlyFromItself: true }): Promise<unknown>;
  append(event: Event): Promise<unknown>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  contexts: { list(options: { under: string }): Promise<{ path: string }[]> };
  facets: { get(name: string): { liveChangesSince(rev: number): Promise<unknown> } };
  processors: {
    enable(name: string, spec: Record<string, unknown>): Promise<unknown>;
    list(): Promise<unknown[]>;
  };
};
type View = {
  cd(path: string): View;
  append(event: Event): Promise<unknown>;
  ringable(): Promise<{ actor: string; name: string }[]>;
  invoke(call: string): Promise<unknown>;
  whoami(): Promise<{ path: string }>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  subscribe(input: {
    consumes?: string[];
    afterOffset?: number;
    target: (events: unknown[]) => void;
  }): Promise<unknown>;
  subscriptions: { list(): Promise<unknown> };
  rpcStubs: { list(): Promise<unknown> };
  facets: { get(name: string): { snapshot(): Promise<unknown> } };
  kv: { get(key: string): Promise<string | null> };
  repos: { get(repo: string): { readFile(path: string): Promise<string | null> } };
  agents: { get(path: string): { message(input: string): Promise<unknown> } };
};

async function typesAt(view: View): Promise<string[]> {
  return (await view.readEvents(0, 100)).events.map(({ type }) => type);
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("it did not come within 10 s");
}

/** A client's session at `path`, and how its socket closed. */
function session<Itx>(runtime: Miniflare & { origin: string }, path: string) {
  const socket = new WebSocket(`${runtime.origin}${path}`);
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason })),
  );
  return { itx: newWebSocketRpcSession<never>(socket) as unknown as Itx, closed };
}

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  return (await runtime.dispatchFetch(`http://mind.example${path}`)).json();
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/person-threads.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
            Roster: { type: "durable-object", storage: "sqlite" },
            Frame: { type: "durable-object", storage: "sqlite" },
          },
        },
      },
    ],
  });
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return Object.assign(runtime, { origin, [Symbol.asyncDispose]: () => runtime.dispose() });
}
