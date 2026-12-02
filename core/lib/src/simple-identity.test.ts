import { describe, expect, it } from "vitest";
import {
  listsOwner,
  meldAuthorizationOf,
  meldOAuthOptions,
  mindAt,
  mindClientIdOf,
  mindClientOf,
  mindOfClient,
  ownerHashOf,
  readSimpleIdentity,
  type Fetcher,
  SimpleIdentity,
  simpleIdentityOf,
  simpleMindIdOf,
} from "./simple-identity.ts";

const HOST = "iterate.new.example";
const configOf = async (hostname = HOST) => ({
  mindId: await simpleMindIdOf(hostname),
  controlPlaneHostname: hostname,
  ownerEmails: ["Owner@new.example"],
  ownerEmailPatterns: ["*@staff.example"],
});

/** A web where each hostname answers one document at `/.well-known/iterate`, or 404. */
const web =
  (documents: Record<string, unknown>): Fetcher =>
  async (request) => {
    const url = new URL(request.url);
    const document = url.pathname === "/.well-known/iterate" && documents[url.hostname];
    return document ? Response.json(document) : new Response("no", { status: 404 });
  };

describe("a simple mind's document", () => {
  it("names the id of its hostname, its owners as hashes, and itself as an OAuth client", async () => {
    const config = await configOf();
    const identity = await simpleIdentityOf(config);
    expect(SimpleIdentity.parse(identity)).toEqual(identity);
    expect(identity.mind).toMatch(/^[0-9a-f]{64}$/);
    expect(identity.mind).not.toBe(await simpleMindIdOf("iterate.other.example"));
    expect(identity.hostnames).toEqual([HOST]);
    expect(identity.client_id).toBe(`https://${HOST}/.well-known/iterate`);
    expect(identity.redirect_uris).toEqual([
      `https://${HOST}/secrets/oauth/callback`,
      `https://${HOST}/sign-in/mind/callback`,
    ]);
    expect(identity.token_endpoint_auth_method).toBe("none");
    expect(JSON.stringify(identity).toLowerCase()).not.toContain("owner@");
    expect(identity.owners).toEqual([
      { emailHash: await ownerHashOf(config.mindId, "owner@new.example") },
      { pattern: "*@staff.example" },
    ]);
    // small enough to be a client metadata document, which a server reads 5 KiB of
    expect(JSON.stringify(identity).length).toBeLessThan(5 * 1024);
  });

  it("matches an owner by the hash of the address or by a pattern of exactly its domain", async () => {
    const identity = await simpleIdentityOf(await configOf());
    expect(await listsOwner(identity, " OWNER@new.example ")).toBe(true);
    expect(await listsOwner(identity, "anyone@staff.example")).toBe(true);
    expect(await listsOwner(identity, "anyone@sub.staff.example")).toBe(false);
    expect(await listsOwner(identity, "other@new.example")).toBe(false);
    expect(await listsOwner(identity, "a@b@staff.example")).toBe(false);
  });

  it("is believed where it was read, and only when it names that hostname's own id", async () => {
    const identity = await simpleIdentityOf(await configOf());
    const read = (hostname: string, documents: Record<string, unknown>) =>
      readSimpleIdentity(hostname, { fetch: web(documents) });
    expect(await read(HOST, { [HOST]: identity })).toEqual(identity);
    // another host that serves the same document is not that mind
    expect(await read("iterate.thief.example", { "iterate.thief.example": identity })).toEqual({
      refused: "the document does not name iterate.thief.example",
    });
    // nor is a host that names itself and another mind's id
    expect(
      await read("iterate.thief.example", {
        "iterate.thief.example": {
          ...(await simpleIdentityOf(await configOf("iterate.thief.example"))),
          mind: identity.mind,
        },
      }),
    ).toEqual({ refused: "the document's mind is not the id of iterate.thief.example" });
    expect(
      await read(HOST, { [HOST]: { ...identity, client_id: "https://iterate.thief.example/x" } }),
    ).toEqual({ refused: "the document's client_id is not its own address" });
    expect(await read(HOST, {})).toEqual({ refused: `${HOST} answered 404` });
    expect(await read("not a host", {})).toEqual({ refused: "that is no hostname" });
    expect(await read(HOST, { [HOST]: { ...identity, version: 1 } })).toEqual({
      refused: "the document is no identity of version 2",
    });
  });

  it("follows no redirect and asks by https", async () => {
    const asked: Request[] = [];
    await readSimpleIdentity(HOST, {
      fetch: async (request) => {
        asked.push(request);
        return new Response("no", { status: 404 });
      },
    });
    expect(asked.map((request) => [request.url, request.redirect])).toEqual([
      // "manual", never "error": workerd refuses to build a Request with "error" at the platform's
      // compatibility date, and every simple mind then read as one that did not answer
      [`https://${HOST}/.well-known/iterate`, "manual"],
    ]);
    expect(
      await readSimpleIdentity(HOST, {
        fetch: async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
      }),
    ).toEqual({ refused: `${HOST} answered 302` });
  });
});

describe("a mind as an OAuth client", () => {
  it("has one client id for each kind of identity", () => {
    expect(mindClientIdOf({ controlPlaneHostname: HOST, identity: "simple" })).toBe(
      `https://${HOST}/.well-known/iterate`,
    );
    expect(mindClientIdOf({ controlPlaneHostname: HOST })).toBe(
      `https://${HOST}/.well-known/iterate-client`,
    );
    expect(mindClientOf({ controlPlaneHostname: HOST }).client_id).toBe(
      `https://${HOST}/.well-known/iterate-client`,
    );
  });

  it("is the mind that answers at the client id's hostname, or no mind", async () => {
    const identity = await simpleIdentityOf(await configOf());
    const fetch = web({ [HOST]: identity });
    expect(await mindAt(HOST, { fetch })).toEqual({
      mind: identity.mind,
      hostname: HOST,
      simple: true,
    });
    expect(await mindOfClient(identity.client_id, { fetch })).toEqual({
      mind: identity.mind,
      hostname: HOST,
      simple: true,
    });
    // a simple mind is no client by the document of a mind with a log
    expect(await mindOfClient(`https://${HOST}/.well-known/iterate-client`, { fetch })).toBeNull();
    // nor is any other address of it, nor a client that is no URL, nor a host with no document
    expect(await mindOfClient(`https://${HOST}/.well-known/iterate?x=1`, { fetch })).toBeNull();
    expect(await mindOfClient(`https://${HOST}/client.json`, { fetch })).toBeNull();
    expect(await mindOfClient("an-mcp-client", { fetch })).toBeNull();
    expect(
      await mindOfClient("https://iterate.none.example/.well-known/iterate", { fetch }),
    ).toBeNull();
    expect(await mindAt("iterate.none.example", { fetch })).toEqual({
      refused: "iterate.none.example publishes no identity",
    });
  });
});

describe("a meld", () => {
  it("is an OAuth grant that this mind's vault begins and keeps", () => {
    const from = { controlPlaneHostname: HOST, identity: "simple" as const };
    expect(meldOAuthOptions({ to: "iterate.old.example", from })).toEqual({
      path: "/secrets/meld.iterate.old.example",
      options: {
        authorizationEndpoint: "https://iterate.old.example/oauth2/auth",
        tokenEndpoint: "https://iterate.old.example/oauth2/token",
        clientId: `https://${HOST}/.well-known/iterate`,
        clientAuth: "none",
        scope: "meld",
        extra: { resource: "https://iterate.old.example/api" },
        urls: ["https://iterate.old.example"],
        straightToProvider: true,
      },
    });
    const named = meldOAuthOptions({
      to: "iterate.old.example",
      from,
      urls: ["https://iterate.old.example", "https://connect.old.example"],
      next: `https://${HOST}/done`,
    });
    expect(named.options.urls).toEqual([
      "https://iterate.old.example",
      "https://connect.old.example",
    ]);
    expect(named.options.next).toBe(`https://${HOST}/done`);
    expect(() => meldOAuthOptions({ to: HOST, from })).toThrow(/another mind/);
    expect(() => meldOAuthOptions({ to: "https://x.example/", from })).toThrow(/another mind/);
  });

  it("is sent as a placeholder that the vault fills", () => {
    expect(meldAuthorizationOf("iterate.old.example")).toBe(
      'Bearer getSecret("/secrets/meld.iterate.old.example", { field: "accessToken" })',
    );
  });
});
