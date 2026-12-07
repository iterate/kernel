// shares.test.ts — a share's session, in workerd (./fixtures/shares.ts says what the Worker is): a
// share is one append at /shares<path>/<id>, its thing is opened for a person who holds it, and
// what the person does through the session's handle is stamped as theirs and the share's.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import type { Share } from "iterate/shares";
import { expect, test } from "vitest";

const ROOM = "/rooms/a";
const CREATED = "events.iterate.com/share/created";
const ENDED = "events.iterate.com/share/ended";
const ADA = { actor: "usr_guest_ada", name: "Ada", kind: "guest" };
const thing = { repo: "/repos/things", export: "default", file: "thing.js" };
const share = (more: object = {}) => ({
  to: "anyone",
  thing,
  args: { path: ROOM },
  page: ROOM,
  until: null,
  ...more,
});
const hashOf = async (text: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");

test(
  "a person's acts through a share's session are stamped with them and the share, a facet method that forPerson does not offer is refused there, and only who holds a live share opens it",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime.ws("/member"));
    const room = member.cd(ROOM);
    expect(
      await room.facets
        .get("room", { source: { "worker.js": runtime.thing }, cacheKey: "room", className: "Room" })
        .hello(),
    ).toBe("hi");

    const S1 = "/shares/rooms/a/s1";
    await member.cd(S1).append({ type: CREATED, payload: share() });
    const ada = session<Shared>(runtime.ws(`/share?path=${S1}&actor=${ADA.actor}&name=Ada`));
    const asAda = { principal: ADA, grant: `share:${S1}` };
    expect(await ada.told()).toEqual({ args: { path: ROOM }, person: ADA, share: S1, asker: asAda });

    // THE CARD'S FIRST: a person's act through the session's handle is stamped with that person
    await ada.append("one");
    const stamps = async (type: string) =>
      (await room.readEvents(0, 1000)).events
        .filter((event) => event.type === type)
        .map(({ source }) => source.onBehalfOf ?? null);
    expect(await stamps("demo/shared")).toEqual([asAda]);

    // THE CARD'S SECOND: a method that forPerson does not offer is refused through the session's
    // handle, and runs through the mind's, which names nobody; a person method runs and is theirs
    await expect(ada.wholeBySession("x")).rejects.toThrow(/"whole" is not offered to a person/);
    expect(await ada.wholeByMind("x")).toBe("the whole state");
    expect(await stamps("demo/whole")).toEqual([null]);
    expect(await ada.sayBySession("hi")).toEqual({ ...asAda, call: `${ROOM}#room.say` });
    expect(await stamps("demo/said")).toEqual([{ ...asAda, call: `${ROOM}#room.say` }]);

    // A HOLDER MAKES NO SHARE: neither through the session's handle nor by a facet that it calls
    await ada.shareBySession("/shares/rooms/a/s2", share());
    await ada.shareThroughFacet("/shares/rooms/a/s3", share());
    const createdAt = async (path: string) =>
      (await member.cd(path).readEvents(0, 100)).events.find(({ type }) => type === CREATED);
    expect((await createdAt("/shares/rooms/a/s2"))?.source.onBehalfOf).toEqual(asAda);
    expect((await createdAt("/shares/rooms/a/s3"))?.source.onBehalfOf).toEqual({
      ...asAda,
      call: `${ROOM}#room.share`,
    });
    expect(await runtime.open("/shares/rooms/a/s2", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    expect(await runtime.open("/shares/rooms/a/s3", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    expect(await runtime.open(S1, "usr_bob")).toEqual({ ok: true });

    // AN END: by a member's append, or by `until`; and no ended fact for the second
    await member.cd(S1).append({ type: ENDED, payload: {} });
    expect(await runtime.open(S1, "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    await member.cd("/shares/rooms/a/s4").append({ type: CREATED, payload: share({ until: Date.now() - 1 }) });
    expect(await runtime.open("/shares/rooms/a/s4", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });

    // TO AN ADDRESS: whoever proved it, in any case
    await member.cd("/shares/rooms/a/s5").append({ type: CREATED, payload: share({ to: "andy@example.com" }) });
    expect(await runtime.open("/shares/rooms/a/s5", "usr_andy", "&method=email&email=Andy@Example.com")).toEqual({ ok: true });
    expect(await runtime.open("/shares/rooms/a/s5", "usr_bob", "&method=email&email=bob@example.com")).toMatchObject({ refused: "FORBIDDEN" });

    // NO SHARE OF /users/<id> ITSELF
    await member.cd("/shares/users/usr_x/s6").append({ type: CREATED, payload: share() });
    expect(await runtime.open("/shares/users/usr_x/s6", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    await member.cd("/shares/s7").append({ type: CREATED, payload: share({ args: { path: "/users/usr_x" } }) });
    expect(await runtime.open("/shares/s7", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
  },
);

test(
  "a link once is held by the first who joins with its secret, a link many by each; a thing that asks for a member's signature opens only for a signed share",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime.ws("/member"));
    const hash = await hashOf("the secret");

    const ONCE = "/shares/rooms/a/once";
    await member.cd(ONCE).append({ type: CREATED, payload: share({ to: { link: "once", hash } }) });
    expect(await runtime.open(ONCE, "usr_ada")).toMatchObject({ refused: "FORBIDDEN" });
    expect(await runtime.join(ONCE, "not the secret", "usr_ada")).toMatchObject({ refused: "FORBIDDEN" });
    expect(await runtime.join(ONCE, "the secret", "usr_ada")).toEqual({ ok: true });
    expect(await runtime.join(ONCE, "the secret", "usr_ada")).toEqual({ ok: true });
    expect(await runtime.join(ONCE, "the secret", "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    expect(await runtime.open(ONCE, "usr_ada")).toEqual({ ok: true });
    expect(await runtime.open(ONCE, "usr_bob")).toMatchObject({ refused: "FORBIDDEN" });
    // the join is the platform's own fact: a member's append of one counts for nobody
    await expect(
      member.cd(ONCE).append({ type: "events.iterate.com/share/joined", payload: { person: { actor: "usr_bob" } } }),
    ).rejects.toThrow(/the platform's own fact/);

    const MANY = "/shares/rooms/a/many";
    await member.cd(MANY).append({ type: CREATED, payload: share({ to: { link: "many", hash } }) });
    expect(await runtime.join(MANY, "the secret", "usr_ada")).toEqual({ ok: true });
    expect(await runtime.join(MANY, "the secret", "usr_bob")).toEqual({ ok: true });
    expect(await runtime.open(MANY, "usr_ada")).toEqual({ ok: true });
    expect(await runtime.open(MANY, "usr_bob")).toEqual({ ok: true });

    const signedThing = { ...thing, export: "Signed" };
    await member.cd("/shares/rooms/a/unsigned").append({ type: CREATED, payload: share({ thing: signedThing }) });
    expect(await runtime.open("/shares/rooms/a/unsigned", "usr_ada")).toMatchObject({
      refused: "FORBIDDEN",
      message: expect.stringMatching(/a member signed/),
    });
    expect(await runtime.signed("/shares/rooms/a/signed", share({ thing: signedThing }))).toEqual({ ok: true });
    expect(await runtime.open("/shares/rooms/a/signed", "usr_ada")).toEqual({ ok: true });
  },
);

test(
  "a share's socket: its door opens the thing for who holds the share, a link's secret goes in join(), and the socket closes at a share/ended that counts and at until",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime.ws("/member"));
    await member
      .cd(ROOM)
      .facets.get("room", { source: { "worker.js": runtime.thing }, cacheKey: "room", className: "Room" })
      .hello();
    const S1 = "/shares/rooms/a/sock";
    await member.cd(S1).append({ type: CREATED, payload: share() });

    // no one signed in gets no socket
    expect((await fetch(runtime.http(`/socket?path=${S1}&anon`))).status).toBe(401);

    const ada = socket<Door>(runtime.ws(`/socket?path=${S1}&actor=${ADA.actor}&name=Ada`));
    expect(await ada.main.whoami()).toEqual({ person: ADA, share: S1 });
    const thing = ada.main.open();
    await thing.append("by the socket");
    expect(
      (await member.cd(ROOM).readEvents(0, 100)).events
        .filter(({ type }) => type === "demo/shared")
        .map(({ source }) => source.onBehalfOf),
    ).toEqual([{ principal: ADA, grant: `share:${S1}` }]);

    // the holder's own end counts for nothing; a member's closes the socket, pushed
    await thing.endBySession();
    expect(await thing.told()).toMatchObject({ share: S1 });
    await member.cd(S1).append({ type: ENDED, payload: {} });
    expect(await ada.closed).toEqual({ code: 1008, reason: "this share has ended" });

    // AT UNTIL
    const S2 = "/shares/rooms/a/until";
    await member.cd(S2).append({ type: CREATED, payload: share({ until: Date.now() + 2_000 }) });
    const bob = socket<Door>(runtime.ws(`/socket?path=${S2}&actor=usr_bob&name=Bob`));
    await bob.main.open().told();
    expect(await bob.closed).toEqual({ code: 1008, reason: "this share's time is over" });

    // A LINK: open refuses before the join, join takes the secret alone
    const S3 = "/shares/rooms/a/link";
    await member.cd(S3).append({
      type: CREATED,
      payload: share({ to: { link: "once", hash: await hashOf("the secret") } }),
    });
    const cy = socket<Door>(runtime.ws(`/socket?path=${S3}&actor=usr_cy&name=Cy`));
    await expect(cy.main.open()).rejects.toThrow(/no share of yours/);
    await expect(cy.main.join("not it")).rejects.toThrow(/no share of yours/);
    expect(await cy.main.join("the secret").told()).toMatchObject({ share: S3 });
    const dee = socket<Door>(runtime.ws(`/socket?path=${S3}&actor=usr_dee&name=Dee`));
    await expect(dee.main.join("the secret")).rejects.toThrow(/no share of yours/);
  },
);

test(
  "a block of the person closes their open share socket by push, and a blocked person opens none; a block that is no platform fact counts for nothing",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime.ws("/member"));
    const S1 = "/shares/rooms/a/blocks";
    await member.cd(S1).append({ type: CREATED, payload: share() });

    // blocked once and let in again: the last platform fact says
    expect(await runtime.block("usr_eve")).toEqual({ ok: true });
    expect(await runtime.block("usr_eve", true)).toEqual({ ok: true });
    const eve = socket<Door>(runtime.ws(`/socket?path=${S1}&actor=usr_eve&name=Eve`));
    const thing = eve.main.open();
    expect(await thing.told()).toMatchObject({ share: S1 });

    // a member's own append of a block is no platform fact
    await member
      .cd("/users/usr_eve")
      .append({ type: "events.iterate.com/account/person-blocked", payload: {} });
    expect(await thing.told()).toMatchObject({ share: S1 });

    expect(await runtime.block("usr_eve")).toEqual({ ok: true });
    expect(await eve.closed).toEqual({ code: 1008, reason: "your access ended" });

    const again = socket<Door>(runtime.ws(`/socket?path=${S1}&actor=usr_eve&name=Eve`));
    await expect(again.main.open()).rejects.toThrow(/no share of yours/);
  },
);

test(
  "a share's context holds its share as live state: liveSnapshot seeds it and ending pushes a delta",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const member = session<Member>(runtime.ws("/member"));
    const S1 = "/shares/rooms/a/live";
    await member.cd(S1).append({ type: CREATED, payload: share() });
    const at = member.cd(S1) as unknown as {
      facets: { get(name: string): { liveSnapshot(): Promise<{ rev: number; state: Share | null }> } };
      subscribe(spec: { target: (events: { type: string; payload: { key?: string; rev?: number } }[]) => void; consumes: string[] }): Promise<{ [Symbol.dispose](): void }>;
    };
    const seed = await at.facets.get("share").liveSnapshot();
    expect(seed.state).toMatchObject({ path: S1, ended: false, created: { to: "anyone" } });
    const deltas: { key?: string; rev?: number }[] = [];
    const sub = await at.subscribe({
      consumes: ["events.iterate.com/itx/live-state-changed"],
      target: (events) => {
        for (const ev of events) if (ev.payload?.key === "share") deltas.push(ev.payload);
      },
    });
    await member.cd(S1).append({ type: ENDED, payload: {} });
    for (let tries = 0; deltas.length === 0 && tries < 100; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(deltas.length).toBeGreaterThan(0);
    const after = await at.facets.get("share").liveSnapshot();
    expect(after.state).toMatchObject({ ended: true });
    expect(after.rev).not.toBe(seed.rev);
    sub[Symbol.dispose]();

    await expect(
      (member.cd(ROOM) as unknown as typeof at).facets.get("share").liveSnapshot(),
    ).rejects.toThrow();
  },
);

type Event = { type: string; payload: unknown; source: { onBehalfOf?: object } };
type Member = {
  cd(path: string): Member;
  append(event: object): Promise<unknown>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: Event[] }>;
  facets: { get(name: string, spec: unknown): { hello(): Promise<string> } };
};
type Door = {
  whoami(): Promise<unknown>;
  open(): Shared;
  join(secret: string): Shared;
};
type Shared = {
  endBySession(): Promise<void>;
  told(): Promise<unknown>;
  append(text: string): Promise<void>;
  wholeByMind(text: string): Promise<string>;
  wholeBySession(text: string): Promise<string>;
  sayBySession(text: string): Promise<unknown>;
  shareBySession(path: string, payload: object): Promise<void>;
  shareThroughFacet(path: string, payload: object): Promise<void>;
};

/** A session whose socket's close is told. */
function socket<Main>(address: string) {
  const ws = new WebSocket(address);
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", ({ code, reason }) => resolve({ code, reason })),
  );
  return { main: newWebSocketRpcSession<never>(ws) as unknown as Main, closed };
}

function session<Main>(address: string): Main {
  return newWebSocketRpcSession<never>(new WebSocket(address)) as unknown as Main;
}

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);
async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [here(entry)],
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
  const [worker, sdk, thing] = await Promise.all([
    bundled("./fixtures/shares.ts"),
    bundled("./fixtures/share-asker-sdk.ts"),
    readFile(here("./fixtures/shares-thing.js"), "utf8"),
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
            modules: { "worker.js": { type: "esm" as const, contents: worker } },
          },
          env: {
            CONTEXTS: { type: "durable-object", worker: "mind", exportName: "IterateContextDurableObject" },
            CF_VERSION_METADATA: { type: "version-metadata" },
            LOADER: { type: "worker-loader" },
            SDK: { type: "text", value: sdk },
            THING: { type: "text", value: thing },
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
  const origin = (await runtime.ready).href.replace(/\/$/, "");
  const json = async (route: string, init?: RequestInit) =>
    (await (await fetch(`${origin}${route}`, init)).json()) as Record<string, unknown>;
  return {
    thing,
    ws: (route: string) => `${origin.replace(/^http/, "ws")}${route}`,
    http: (route: string) => `${origin}${route}`,
    block: (actor: string, unblock = false) => json(`/block?actor=${actor}${unblock ? "&unblock" : ""}`),
    open: (path: string, actor: string, more = "") =>
      json(`/share?path=${encodeURIComponent(path)}&actor=${actor}&name=${actor}${more}`),
    join: (path: string, secret: string, actor: string) =>
      json(`/join?path=${encodeURIComponent(path)}&secret=${encodeURIComponent(secret)}&actor=${actor}&name=${actor}`),
    signed: (path: string, payload: object) =>
      json(`/signed?path=${encodeURIComponent(path)}`, { method: "POST", body: JSON.stringify(payload) }),
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}
