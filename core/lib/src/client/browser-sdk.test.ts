import { expect, test } from "vitest";
import {
  clearTicket,
  ensureApiToken,
  getToken,
  guest,
  handleOAuthCallback,
  redeemTicket,
} from "./browser-sdk.ts";

function memStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  };
}

test("redeemTicket stores guest session in sessionStorage, guest() reads it, and clearTicket() clears it", async () => {
  const session = memStorage();
  const cp = "https://iterate.example.com";
  const loc = {
    href: "https://meet.example.com/room/1",
    origin: "https://meet.example.com",
    pathname: "/room/1",
    search: "",
    hash: "",
    assign() {},
  };
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe(`${cp}/api/ticket`);
    expect(JSON.parse(String(init?.body))).toEqual({ ticket: "itkt_abc", name: "Ada" });
    return Response.json({
      access_token: "itgs_session1",
      token_type: "Bearer",
      expires_in: 3600,
      guest: {
        userId: "guest:tkt_1:ab",
        name: "Ada",
        method: "guest",
        ticket: { id: "tkt_1", path: "/apps/meet", facets: ["room"] },
      },
    });
  };

  const redeemed = await redeemTicket("itkt_abc", {
    name: "Ada",
    controlPlaneOrigin: cp,
    sessionStore: session.storage,
    fetchImpl,
    locationObj: loc,
  });
  expect(redeemed.guest.name).toBe("Ada");
  expect(session.map.has(`iterate:ticket:${cp}:${loc.origin}`)).toBe(true);
  expect(guest({ controlPlaneOrigin: cp, sessionStore: session.storage, locationObj: loc })).toEqual(
    redeemed.guest,
  );

  clearTicket({ controlPlaneOrigin: cp, sessionStore: session.storage, locationObj: loc });
  expect(guest({ controlPlaneOrigin: cp, sessionStore: session.storage, locationObj: loc })).toBeNull();
});

test("iterate-scope tokens live in sessionStorage only (never localStorage, never refresh_token) and callback restores returnTo", async () => {
  const local = memStorage();
  const session = memStorage();
  const cp = "https://iterate.example.com";
  const resource = `${cp}/api`;
  session.storage.setItem(
    `iterate:oauth-flow:${cp}:${resource}`,
    JSON.stringify({
      clientId: "cli_1",
      redirectUri: "https://view.example.com/",
      tokenEndpoint: `${cp}/oauth2/token`,
      verifier: "ver_1",
      state: "st_1",
      resource,
      scope: "iterate",
      returnTo: "/threads/42?tab=live",
    }),
  );
  const replaced: string[] = [];
  const loc = {
    href: "https://view.example.com/?code=c1&state=st_1",
    origin: "https://view.example.com",
    pathname: "/",
    search: "?code=c1&state=st_1",
    hash: "",
    assign() {},
  };
  const fetchImpl = async () =>
    Response.json({ access_token: "tok_api", refresh_token: "ref_secret", expires_in: 3600 });

  const done = await handleOAuthCallback({
    controlPlaneOrigin: cp,
    resource,
    storage: local.storage,
    flowStorage: session.storage,
    fetchImpl,
    locationObj: loc,
    historyObj: { replaceState: (_d, _u, url) => replaced.push(String(url)) },
  });
  expect(done).toEqual({ token: "tok_api", resource, returnTo: "/threads/42?tab=live" });
  expect(replaced).toEqual(["/threads/42?tab=live"]);
  expect(local.map.size).toBe(0);
  const stored = JSON.parse(session.map.get(`iterate:api-token:${cp}`)!);
  expect(stored.access_token).toBe("tok_api");
  expect(stored.refresh_token).toBeUndefined();

  // Subsequent non-interactive ensureApiToken reads from memory/sessionStorage without localStorage
  const again = await ensureApiToken({
    controlPlaneOrigin: cp,
    interactive: false,
    storage: local.storage,
    flowStorage: session.storage,
  });
  expect(again?.token).toBe("tok_api");
});

test("interactive sign-in uses fixed origin client_id with zero /oauth2/register or network calls", async () => {
  const local = memStorage();
  const session = memStorage();
  const cp = "https://iterate.fresh-origin.test";
  const assigned: string[] = [];
  let fetchCalls = 0;
  const loc = {
    href: "https://dash.example.com/agents/main?tab=1",
    origin: "https://dash.example.com",
    pathname: "/agents/main",
    search: "?tab=1",
    hash: "",
    assign(url: string) {
      assigned.push(url);
    },
  };

  await ensureApiToken({
    controlPlaneOrigin: cp,
    storage: local.storage,
    flowStorage: session.storage,
    locationObj: loc,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("should not call fetch before redirecting");
    },
  });

  expect(fetchCalls).toBe(0);
  expect(assigned).toHaveLength(1);
  const authUrl = new URL(assigned[0]!);
  expect(authUrl.origin + authUrl.pathname).toBe(`${cp}/oauth2/auth`);
  expect(authUrl.searchParams.get("client_id")).toBe("https://dash.example.com");
  expect(authUrl.searchParams.get("redirect_uri")).toBe("https://dash.example.com/");
  expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  expect(local.map.size).toBe(0);
});

test("getToken completes an API sign-in return by matching state even when a stale page-origin flow sits in localStorage", async () => {
  const local = memStorage();
  const session = memStorage();
  const cp = "https://iterate.example.com";
  const pageOrigin = "https://meet.example.com";
  local.storage.setItem(
    `iterate:oauth-flow:${cp}:${pageOrigin}`,
    JSON.stringify({
      clientId: pageOrigin,
      redirectUri: `${pageOrigin}/`,
      tokenEndpoint: `${cp}/oauth2/token`,
      verifier: "stale_ver",
      state: "st_stale",
      resource: pageOrigin,
      scope: "identity",
      returnTo: "/",
    }),
  );
  session.storage.setItem(
    `iterate:oauth-flow:${cp}:${cp}/api`,
    JSON.stringify({
      clientId: pageOrigin,
      redirectUri: `${pageOrigin}/`,
      tokenEndpoint: `${cp}/oauth2/token`,
      verifier: "api_ver",
      state: "st_api",
      resource: `${cp}/api`,
      scope: "iterate",
      returnTo: "/calls/standup-42",
    }),
  );
  const replaced: string[] = [];
  const loc = {
    href: `${pageOrigin}/?code=c_api&state=st_api&iss=${encodeURIComponent(cp)}`,
    origin: pageOrigin,
    pathname: "/",
    search: `?code=c_api&state=st_api&iss=${encodeURIComponent(cp)}`,
    hash: "",
    assign() {},
  };
  const exchangedResources: string[] = [];
  const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
    exchangedResources.push(new URLSearchParams(String(init?.body)).get("resource") || "");
    return Response.json({ access_token: "tok_meet_api", expires_in: 3600 });
  };

  const token = await getToken({
    controlPlaneOrigin: cp,
    storage: local.storage,
    flowStorage: session.storage,
    fetchImpl,
    locationObj: loc,
    historyObj: { replaceState: (_d, _u, url) => replaced.push(String(url)) },
  });
  expect(token).toBe("tok_meet_api");
  expect(exchangedResources).toEqual([`${cp}/api`]);
  expect(replaced).toEqual(["/calls/standup-42"]);
  expect(JSON.parse(session.map.get(`iterate:api-token:${cp}`)!).access_token).toBe("tok_meet_api");
  expect(session.map.has(`iterate:oauth-flow:${cp}:${cp}/api`)).toBe(false);
});

test("transient 5xx token exchange preserves flow for retry; default returnTo strips stale OAuth params", async () => {
  const local = memStorage();
  const session = memStorage();
  const cp = "https://iterate.example.com";
  const flowKey = `iterate:oauth-flow:${cp}:${cp}/api`;
  const loc = {
    href: "https://meet.example.com/?code=c1&state=st_retry&iss=https%3A%2F%2Fiterate.example.com",
    origin: "https://meet.example.com",
    pathname: "/",
    search: "?code=c1&state=st_retry&iss=https%3A%2F%2Fiterate.example.com",
    hash: "",
    assign() {},
  };
  session.storage.setItem(
    flowKey,
    JSON.stringify({
      clientId: "https://meet.example.com",
      redirectUri: "https://meet.example.com/",
      tokenEndpoint: `${cp}/oauth2/token`,
      verifier: "ver_retry",
      state: "st_retry",
      resource: `${cp}/api`,
      scope: "iterate",
      returnTo: "/calls/retry-room",
    }),
  );

  let attempt = 0;
  const fetchImpl = async () => {
    attempt += 1;
    if (attempt === 1) return new Response("upstream down", { status: 503 });
    return Response.json({ access_token: "tok_after_retry", expires_in: 3600 });
  };

  await expect(
    handleOAuthCallback({
      controlPlaneOrigin: cp,
      storage: local.storage,
      flowStorage: session.storage,
      fetchImpl,
      locationObj: loc,
    }),
  ).rejects.toThrow(/503/);
  expect(session.map.has(flowKey)).toBe(true);

  const replaced: string[] = [];
  const retried = await handleOAuthCallback({
    controlPlaneOrigin: cp,
    storage: local.storage,
    flowStorage: session.storage,
    fetchImpl,
    locationObj: loc,
    historyObj: { replaceState: (_d, _u, url) => replaced.push(String(url)) },
  });
  expect(retried?.token).toBe("tok_after_retry");
  expect(replaced).toEqual(["/calls/retry-room"]);
  expect(session.map.has(flowKey)).toBe(false);

  // Starting a fresh interactive sign-in from a stuck callback URL strips OAuth params from returnTo
  const cpFresh = "https://iterate.strip-return.test";
  await ensureApiToken({
    controlPlaneOrigin: cpFresh,
    storage: local.storage,
    flowStorage: session.storage,
    locationObj: {
      href: "https://meet.example.com/?code=old&state=old&iss=https%3A%2F%2Fiterate.strip-return.test#room",
      origin: "https://meet.example.com",
      pathname: "/",
      search: "?code=old&state=old&iss=https%3A%2F%2Fiterate.strip-return.test",
      hash: "#room",
      assign() {},
    },
  });
  const savedFlow = JSON.parse(session.map.get(`iterate:oauth-flow:${cpFresh}:${cpFresh}/api`)!);
  expect(savedFlow.returnTo).toBe("/#room");
});
