// worker-asker.test.ts — who a loaded worker's method is told asked for it, in workerd
// (./fixtures/worker-asker.ts): the real context's class, a loader, a member's session and a
// guest's view on capnweb sockets. The loaded code answers `onBehalfOf()` and `callerPath()` of
// iterate/sdk after a wait. ONE LOADED WORKER ANSWERS EVERY CALLER, so the asker is each call's
// own; and it is the kernel's word, which no caller sets.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/rooms/a";

/** The loaded code: an app (`default`), and a facet that offers a person two methods. `inFlight`
 *  is the module's, so it counts the calls that one isolate runs at once. */
const CODE = `
import { callerPath, onBehalfOf } from "./sdk.js";
let inFlight = 0;
const told = () => ({ asker: onBehalfOf() ?? null, from: callerPath() ?? null });
const askerOf = (spec) => "async (itx) => itx.workers.get(" + JSON.stringify(spec) + ").asker()";
export default ({ getItx }) => ({
  async asker(ms = 0) {
    inFlight++;
    try {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { ...told(), inFlight };
    } finally {
      inFlight--;
    }
  },
  // another app's call of this one
  async throughAnother(spec) {
    using itx = getItx();
    return await itx.workers.get(spec).asker();
  },
  // a delivery, and a script that the delivery's code runs, as an agent's turn runs one
  async processEvent({ event, itx }) {
    const { spec } = event.payload;
    const script = await itx.run(askerOf(spec));
    await itx.append({ type: "demo/seen", payload: { of: event.offset, delivery: told(), script } });
  },
});
export const Room = ({ getItx }) => ({
  hello: () => "hi",
  forPerson() {
    return {
      async ask(spec, ms) {
        using itx = getItx();
        return await itx.workers.get(spec).asker(ms);
      },
      async say(spec) {
        using itx = getItx();
        await itx.append({ type: "demo/said", payload: { spec } });
      },
    };
  },
});
`;
const SPEC = { source: { "worker.js": CODE }, cacheKey: "probe" };
const ANOTHER = { ...SPEC, cacheKey: "another" };

const MEMBER = { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" };
const GUEST = { actor: "user_guest_1", name: "Bob", kind: "guest" };
const NOBODY = { asker: null, from: ROOM };

test(
  "a loaded worker's method is told who asked: a member with the mark, a guest and a script's member with none, and nobody for an agent's script, another app and a delivery",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime, "/member").itx;
    const guest = session<View>(runtime, "/guest").itx;
    const room = member.cd(ROOM);
    // the facet of the room, which its context keeps by its name from here on
    await room.facets.get("room", { ...SPEC, className: "Room" }).hello();
    const ask = (...args: unknown[]) =>
      guest.invoke(["itx", "facets", ["get", "room"], ["ask", SPEC, ...args]]);

    // (a) A MEMBER'S PAGE: the member, with the only mark of one
    const memberAsked = {
      asker: {
        principal: MEMBER,
        via: { appPage: "mind.example" },
        call: "/#workers.asker",
        member: true,
      },
      from: "/",
    };
    expect(await member.workers.get(SPEC).asker()).toMatchObject(memberAsked);
    // by the app's name too, which a rule of the root spells (`itx.<app>`): the rule is a stored
    // row, and the call is still the member's
    await member.provide(["itx", "probe"], ["itx", "builtins", "workers", ["get", SPEC]]);
    expect(await member.probe.asker()).toMatchObject(memberAsked);
    // (b) A GUEST'S PAGE, through the person method of a facet: the guest, and no member
    const guestAsked = {
      asker: { principal: GUEST, via: { appPage: "meet.example" }, call: `${ROOM}#room.ask` },
      from: ROOM,
    };
    const asGuest = await ask();
    expect(asGuest).toMatchObject(guestAsked);
    expect(asGuest.asker).not.toHaveProperty("member");
    expect(asGuest.asker?.principal).not.toHaveProperty("email");

    // ONE ISOLATE, CALLS THAT OVERLAP: the guest's whole call is inside the member's, and each
    // reads its own asker after its wait
    const [slow, inside, again] = await Promise.all([
      member.workers.get(SPEC).asker(1_500),
      ask(300),
      member.workers.get(SPEC).asker(600),
    ]);
    expect(inside).toMatchObject(guestAsked);
    expect(inside.asker).not.toHaveProperty("member");
    expect(inside.inFlight).toBeGreaterThanOrEqual(2);
    expect(again).toMatchObject(memberAsked);
    expect(slow).toMatchObject(memberAsked);

    // THE KERNEL SAYS WHO: what a caller sends is the method's arguments, and a guest's call
    // that sends a member's record is still the guest's
    const sent = await ask(0, memberAsked.asker, { onBehalfOf: memberAsked.asker });
    expect(sent).toMatchObject(guestAsked);
    expect(sent.asker).not.toHaveProperty("member");
    await expect(
      member.workers.get(SPEC).callWithCause(undefined, [["asker"]], "/", memberAsked.asker),
    ).rejects.toThrow();

    // (c) A MEMBER'S SCRIPT: the member whose run it is, and NO mark, since code made the call
    const scripted = (await member.run(
      `async (itx) => itx.workers.get(${JSON.stringify(SPEC)}).asker()`,
    )) as Told;
    expect(scripted).toMatchObject({ asker: { principal: MEMBER }, from: "/" });
    expect(scripted.asker?.run).toMatch(/^\/@\d+$/);
    expect(scripted.asker).not.toHaveProperty("member");

    // (f) ANOTHER APP THAT A MEMBER CALLED: nobody, and the path of the app's context
    expect(await member.workers.get(ANOTHER).throughAnother(SPEC)).toMatchObject({
      asker: null,
      from: "/",
    });

    // (g) THE PLATFORM'S OWN CALL, a delivery to a subscription's target, and (d) A SCRIPT OF CODE THAT A DELIVERY BEGAN, as
    // an agent's turn is: nobody. The member appended the event, and is not who asks.
    await room.subscribe({
      name: "probe",
      target: ["itx", "builtins", "workers", ["get", SPEC], "deliverEvent"],
      consumes: ["demo/said"],
      ordered: false,
    });
    await room.append({ type: "demo/said", payload: { spec: SPEC } });
    const ofMember = await seen(room, 1);
    expect(ofMember).toMatchObject({ delivery: NOBODY, script: NOBODY });
    // (e) THE SAME WHEN A GUEST'S MESSAGE BEGAN IT: nobody, not the guest. The event is stamped
    // with the guest, and that is where code reads who began the turn.
    await guest.invoke(["itx", "facets", ["get", "room"], ["say", SPEC]]);
    const ofGuest = await seen(room, 2);
    expect(ofGuest).toMatchObject({ delivery: NOBODY, script: NOBODY });
    const said = (await room.readEvents(0, 1000)).events.filter(
      ({ type }) => type === "demo/said",
    );
    expect(said[1]?.source?.onBehalfOf).toMatchObject({ principal: { kind: "guest" } });
  },
);

type Told = {
  asker: { principal: Record<string, unknown>; run?: string } | null;
  from: string | null;
  inFlight: number;
};
type Event = {
  type: string;
  payload?: unknown;
  source?: { onBehalfOf?: unknown };
};
type Probe = {
  asker(ms?: number): Promise<Told>;
  throughAnother(spec: unknown): Promise<Told>;
  callWithCause(...args: unknown[]): Promise<unknown>;
};
type Member = {
  cd(path: string): Member;
  append(event: Event): Promise<unknown>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  run(script: string): Promise<unknown>;
  subscribe(input: unknown): Promise<unknown>;
  workers: { get(spec: unknown): Probe };
  provide(match: unknown, target: unknown): Promise<unknown>;
  probe: Probe;
  facets: { get(name: string, spec: unknown): { hello(): Promise<string> } };
};
type View = { invoke(call: unknown): Promise<Told> };

/** What the delivered code appended of its `count`th event: who its delivery and its script were
 *  told asked. */
async function seen(room: Member, count: number): Promise<unknown> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const { events } = await room.readEvents(0, 1000);
    const found = events.filter(({ type }) => type === "demo/seen");
    if (found.length >= count) return found[count - 1]!.payload;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the delivery did not come within 20 s");
}

function session<Itx>(runtime: Miniflare & { origin: string }, path: string) {
  const socket = new WebSocket(`${runtime.origin}${path}`);
  return { itx: newWebSocketRpcSession<never>(socket) as unknown as Itx };
}

/** One module of the file at `entry`, for workerd. */
async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  return result.outputFiles[0]!.text;
}

async function mind() {
  const [fixture, sdk] = await Promise.all([
    bundled("./fixtures/worker-asker.ts"),
    bundled("./fixtures/worker-asker-sdk.ts"),
  ]);
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: fixture } },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
            LOADER: { type: "worker-loader" },
            SDK: { type: "text", value: sdk },
            COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return Object.assign(runtime, { origin, [Symbol.asyncDispose]: () => runtime.dispose() });
}
