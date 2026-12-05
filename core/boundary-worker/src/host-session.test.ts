import { expect, test } from "vitest";
import type { AuthService } from "iterate/workers";
import { mindHostResponse } from "./host-session.ts";

const config = {
  mindId: "a".repeat(64),
  controlPlaneHostname: "iterate.mind.example",
  zones: ["mind.example"],
  ownerEmails: ["ada@elsewhere.example"],
  topology: "full-cloudflare" as const,
};

// why the redirects stay on the host: `signedOutPage` in ./host-session.ts
test("a sign-out ends on a page of its own host, which then goes on to the sign-in", async () => {
  const auth = {
    whoIs: async () => null,
    hostClient: async () => "client-1",
  } as unknown as AuthService;
  const deps = { auth, config, recordFacts: (response: Response) => response };
  // the app's guard, as `auth.requirePerson` answers a browser with no session
  const forward = async () =>
    new Response(null, {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="iterate", scope="identity"' },
    });
  const signOut = await mindHostResponse(
    new Request("https://cloud.mind.example/.iterate/sign-out", {
      method: "POST",
      headers: { origin: "https://cloud.mind.example", cookie: "__Host-iterate-session=token" },
    }),
    deps,
    forward,
  );
  expect(signOut).toMatchObject({ status: 303 });
  expect(signOut.headers.getSetCookie()).toEqual([
    expect.stringMatching(/^__Host-iterate-session=; .*Max-Age=0$/),
    expect.stringMatching(/^__Host-iterate-signed-out=1; /),
  ]);
  const landing = new URL(signOut.headers.get("location")!, "https://cloud.mind.example/");
  expect(landing).toMatchObject({ origin: "https://cloud.mind.example" });
  const signedOut = await mindHostResponse(
    new Request(landing, { headers: { accept: "text/html" } }),
    deps,
    forward,
  );
  expect(signedOut).toMatchObject({ status: 200 });
  expect(signedOut.headers.get("cache-control")).toBe("no-store");
  const page = await signedOut.text();
  expect(page).toContain('<meta http-equiv="refresh" content="0;url=/">');
  expect(page).toContain("You are signed out of cloud.mind.example.");
});

// An authorization code that the issuer does not take (one of the stack from before the move, or
// one used before) ends on a page whose link starts a new sign-in at the page it began at.
test("a callback whose code the issuer refuses says sign in again, and its link starts the sign-in afresh", async () => {
  const auth = {
    whoIs: async () => null,
    hostClient: async () => "client-1",
    fetch: async () =>
      Response.json(
        { error: "invalid_grant" },
        { status: 400, headers: { "cache-control": "no-store" } },
      ),
  } as unknown as AuthService;
  const deps = { auth, config, recordFacts: (response: Response) => response };
  const forward = async () =>
    new Response(null, {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="iterate", scope="identity"' },
    });
  const begun = await mindHostResponse(
    new Request("https://cloud.mind.example/a/page?x=1", { headers: { accept: "text/html" } }),
    deps,
    forward,
  );
  expect(begun).toMatchObject({ status: 302 });
  const state = new URL(begun.headers.get("location")!).searchParams.get("state")!;
  const flowCookie = begun.headers.getSetCookie()[0]!.split(";")[0]!;
  const callback = await mindHostResponse(
    new Request(
      `https://cloud.mind.example/.iterate/callback?code=old-stack-code&state=${state}&iss=${encodeURIComponent("https://iterate.mind.example")}`,
      {
        headers: { cookie: flowCookie },
      },
    ),
    deps,
    forward,
  );
  expect(callback).toMatchObject({ status: 400 });
  const page = await callback.text();
  expect(page).toContain("The sign-in could not complete. Sign in again.");
  expect(page).toContain('<a href="/a/page?x=1">Sign in again</a>');
  // the link is the page the sign-in began at, which starts a new one
  const fresh = await mindHostResponse(
    new Request("https://cloud.mind.example/a/page?x=1", { headers: { accept: "text/html" } }),
    deps,
    forward,
  );
  expect(fresh).toMatchObject({ status: 302 });
});

test("a person who is no member reads who they are, and can change the account", async () => {
  const auth = {
    whoIs: async () => ({
      principal: { actor: "user-1", email: "ada@sender.example" },
      grant: "grant-1",
      expiresAt: 0,
      member: false,
      method: "email",
    }),
  } as unknown as AuthService;
  const answer = await mindHostResponse(
    new Request("https://dash.mind.example/", {
      headers: { accept: "text/html", cookie: "__Host-iterate-session=token" },
    }),
    { auth, config, recordFacts: (response) => response },
    async () =>
      new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="iterate"' },
      }),
  );
  expect(answer).toMatchObject({ status: 403 });
  const page = await answer.text();
  expect(page).toContain(
    "ada@sender.example, and that address is not a member of iterate.mind.example",
  );
  expect(page).toContain(
    '<form method="post" action="/.iterate/sign-out"><button type="submit">Use another account</button></form>',
  );
});

test("a member whom the app's code refuses reads that the app refused them, and is sent to no sign-in", async () => {
  const auth = {
    whoIs: async () => ({
      principal: { actor: "user-1", email: "ada@sender.example" },
      grant: "grant-1",
      expiresAt: 0,
      member: true,
      method: "email",
    }),
  } as unknown as AuthService;
  const refused = () =>
    new Response("Sign in\n", {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="iterate"' },
    });
  const asked = (accept: string) =>
    mindHostResponse(
      new Request("https://dash.mind.example/", {
        headers: { accept, cookie: "__Host-iterate-session=token" },
      }),
      { auth, config, recordFacts: (response) => response },
      async () => refused(),
    );
  const answer = await asked("text/html");
  expect(answer.status).toBe(401);
  expect(answer.headers.get("location")).toBeNull();
  expect(answer.headers.get("www-authenticate")).toBe('Bearer realm="iterate"');
  expect(answer.headers.get("content-type")).toContain("text/html");
  const page = await answer.text();
  expect(page).toContain("This app refused you");
  expect(page).toContain("You are signed in as ada@sender.example");
  expect(page).toContain("The code that serves dash.mind.example refused your request");
  // a fetch of the same member gets the app's answer as it is
  const fetched = await asked("application/json");
  expect(fetched.status).toBe(401);
  expect(await fetched.text()).toBe("Sign in\n");
});

test("the identity log's path and the stack key's path never reach the mind's own code: the log is the auth Worker's answer for the hostname that was asked, and the key is 404", async () => {
  // the auth Worker answers the log on a hostname that the log's last record lists, else 404
  const askedOfAuth: [string, string | null][] = [];
  const auth = {
    whoIs: async () => null,
    identityLog: async (hostname: string, after: string | null) => {
      askedOfAuth.push([hostname, after]);
      return hostname === "mind.example"
        ? Response.json({ version: 1, mind: "a".repeat(64), head: null, records: [] })
        : new Response("Not found\n", { status: 404 });
    },
  } as unknown as AuthService;
  const reached: string[] = [];
  const answered = async (url: string, method = "GET") => {
    const answer = await mindHostResponse(
      new Request(url, { method }),
      { auth, config, recordFacts: (response) => response },
      async (forwarded) => {
        reached.push(forwarded.url);
        return Response.json({ mind: new URL(url).hostname, records: ["forged"] });
      },
    );
    const text = await answer.text();
    expect(text, url).not.toContain("forged");
    return { status: answer.status, text };
  };
  expect(await answered("https://mind.example/.well-known/iterate")).toEqual({
    status: 200,
    text: JSON.stringify({ version: 1, mind: "a".repeat(64), head: null, records: [] }),
  });
  const after = "b".repeat(64);
  expect(await answered(`https://dash.mind.example/.well-known/iterate?after=${after}`)).toEqual({
    status: 404,
    text: "Not found\n",
  });
  expect(askedOfAuth).toEqual([
    ["mind.example", null],
    ["dash.mind.example", after],
  ]);
  // a record is posted at the control-plane hostname alone, and the key is read there alone
  for (const [url, method] of [
    ["https://mind.example/.well-known/iterate", "POST"],
    ["https://mind.example/.well-known/iterate", "DELETE"],
    ["https://dash.mind.example/keys/stack.json", "GET"],
    // a spelling that a server or a client may take for one of the two paths is the boundary's
    // too, and is answered by nobody
    ["https://mind.example/.well-known/iterate/", "GET"],
    ["https://mind.example/.well-known/Iterate", "GET"],
    ["https://mind.example/.well-known/%69terate", "GET"],
    ["https://mind.example//.well-known/iterate", "GET"],
    ["https://dash.mind.example/keys/%73tack.json", "GET"],
    ["https://dash.mind.example/keys/stack.json/", "GET"],
    ["https://dash.mind.example/KEYS/stack.json", "POST"],
  ] as const)
    expect(await answered(url, method), `${method} ${url}`).toMatchObject({ status: 404 });
  expect(askedOfAuth).toHaveLength(2);
  expect(reached).toEqual([]);
});

// THE PAGE'S ITX, THE CLIENT MODULE AND THE BIRTH'S STATUS ARE THE PATHS UNDER `/.iterate/` THAT GO
// ON TO THE MIND (iterate/mind-ingress `ITX_SOCKET_PATH`, `CLIENT_MODULE_PATH`, `BIRTH_STATUS_PATH`), stamped as any request of the host: the mind Worker answers it. A cookie
// counts on an upgrade from the host's own origin alone, so one from another origin goes on as
// nobody's.
test.for([
  {
    origin: "https://dash.mind.example",
    principal: '{"actor":"user-1","email":"ada@mind.example"}',
  },
  { origin: "https://evil.example", principal: null },
])(
  "/.iterate/itx, /.iterate/client.js and /.iterate/birth from $origin go on to the mind stamped $principal, and any other path under /.iterate/ does not",
  async ({ origin, principal }) => {
    const auth = {
      whoIs: async () => ({
        principal: { actor: "user-1", email: "ada@mind.example" },
        grant: "grant-1",
        expiresAt: 1_900_000_000,
        member: true,
        method: "passkey",
      }),
    } as unknown as AuthService;
    const forwarded: (string | null)[] = [];
    const ask = (path: string) =>
      mindHostResponse(
        new Request(`https://dash.mind.example${path}`, {
          headers: {
            upgrade: "websocket",
            origin,
            cookie: "__Host-iterate-session=token",
            "x-itx-principal": '{"actor":"forged"}',
          },
        }),
        { auth, config, recordFacts: (response) => response },
        async (request) => {
          forwarded.push(request.headers.get("x-itx-principal"));
          return new Response("the mind");
        },
      );
    expect(await (await ask("/.iterate/itx")).text()).toBe("the mind");
    expect((await ask("/.iterate/itx/more")).status).toBe(404);
    expect((await ask("/.iterate/other")).status).toBe(404);
    expect(await (await ask("/.iterate/client.js")).text()).toBe("the mind");
    expect(await (await ask("/.iterate/birth")).text()).toBe("the mind");
    expect(forwarded).toEqual([principal, principal, principal]);
  },
);

// The issuer's part, and which hosts give a code: core/auth-worker/src/host-code.test.ts.
test("a page's script gets its host a session with no navigation: the verifier stays in a cookie that the script cannot read, and the code is taken with it", async () => {
  const taken: unknown[] = [];
  const auth = {
    whoIs: async (token: string) => (token === "live" ? { member: true } : null),
    hostSession: async (input: { code: string; verifier: string; origin: string }) => {
      taken.push(input);
      return input.code === "a-code" ? { token: "a-token", expiresIn: 600 } : null;
    },
  } as unknown as AuthService;
  const deps = { auth, config, recordFacts: (response: Response) => response };
  const posted = (path: string, headers: Record<string, string>, body?: unknown) =>
    mindHostResponse(
      new Request(`https://dash.mind.example${path}`, {
        method: "POST",
        headers,
        body: body ? JSON.stringify(body) : undefined,
      }),
      deps,
      async () => new Response("the mind's own answer"),
    );
  const origin = "https://dash.mind.example";

  const begun = await posted("/.iterate/host-code/begin", { origin });
  expect(begun.status).toBe(200);
  const { ask, challenge } = (await begun.json()) as { ask: string; challenge: string };
  expect(ask).toBe("https://iterate.mind.example/host-code");
  const kept = begun.headers.getSetCookie();
  expect(kept).toEqual([
    expect.stringMatching(/^__Host-iterate-host-code=[\w-]{43}; HttpOnly; Secure; SameSite=Lax; /),
  ]);
  const cookie = kept[0]!.split(";")[0]!;
  expect(challenge).not.toBe(cookie.split("=")[1]);

  const session = await posted("/.iterate/host-code", { origin, cookie }, { code: "a-code" });
  expect(session.status).toBe(204);
  expect(session.headers.getSetCookie()).toEqual([
    expect.stringMatching(/^__Host-iterate-host-code=; .*Max-Age=0$/),
    "__Host-iterate-session=a-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600",
  ]);
  expect(taken).toEqual([{ code: "a-code", verifier: cookie.split("=")[1], origin }]);

  // a code that the issuer refuses sets no session
  const refused = await posted("/.iterate/host-code", { origin, cookie }, { code: "another" });
  expect(refused.status).toBe(403);
  // and leaves the verifier, which may be another tab's
  expect(refused.headers.getSetCookie()).toEqual([]);

  // a browser that did not begin here holds no verifier: the issuer is not asked
  taken.length = 0;
  expect((await posted("/.iterate/host-code", { origin }, { code: "a-code" })).status).toBe(403);
  // a page of another host of the mind, and a request with no Origin, are refused at both paths
  for (const path of ["/.iterate/host-code/begin", "/.iterate/host-code"])
    for (const headers of [{ origin: "https://www.mind.example", cookie }, { cookie }] as Record<
      string,
      string
    >[])
      expect((await posted(path, headers, { code: "a-code" })).status, path).toBe(403);
  // a person who signed out of this host stays signed out
  const signedOut = `${cookie}; __Host-iterate-signed-out=1`;
  expect(
    (await posted("/.iterate/host-code/begin", { origin, cookie: "__Host-iterate-signed-out=1" }))
      .status,
  ).toBe(409);
  expect(
    (await posted("/.iterate/host-code", { origin, cookie: signedOut }, { code: "a-code" })).status,
  ).toBe(403);
  expect(taken).toEqual([]);
  // a browser that has a session here is told so, and gets no verifier
  const has = await posted("/.iterate/host-code/begin", {
    origin,
    cookie: "__Host-iterate-session=live",
  });
  expect([has.status, has.headers.getSetCookie()]).toEqual([204, []]);
});

// The issuer's part, the bounds and which hosts take a guest: core/auth-worker/src/guest-sign-in.test.ts.
test("a page of a host that takes guests makes one with no navigation and no name: the session is set in the answer, and the facts are recorded", async () => {
  const asked: unknown[] = [];
  const recorded: (string | null)[] = [];
  const facts = [
    { path: "/users/user_1", events: [{ type: "events.iterate.com/account/guest-signed-in" }] },
  ];
  const auth = {
    whoIs: async (token: string) => (token === "live" ? { member: false } : null),
    guestSession: async (input: { origin: string; address: string | null }) => {
      asked.push(input);
      if (input.origin !== "https://chat.mind.example") return { refused: "host", facts: [] };
      if (input.address === "192.0.2.9") return { refused: "rate", facts };
      return { token: "a-guest-token", expiresIn: 14_400, facts };
    },
  } as unknown as AuthService;
  const deps = {
    auth,
    config,
    recordFacts: (response: Response) => {
      recorded.push(response.headers.get("x-iterate-facts"));
      return response;
    },
  };
  const posted = (host: string, headers: Record<string, string>) =>
    mindHostResponse(
      new Request(`https://${host}/.iterate/guest`, { method: "POST", headers }),
      deps,
      async () => new Response("the mind's own answer"),
    );
  const origin = "https://chat.mind.example";

  const made = await posted("chat.mind.example", { origin, "cf-connecting-ip": "192.0.2.1" });
  expect(made.status).toBe(204);
  expect(made.headers.getSetCookie()).toEqual([
    "__Host-iterate-session=a-guest-token; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=14400",
  ]);
  expect(asked).toEqual([{ origin, address: "192.0.2.1" }]);
  expect(recorded).toEqual([expect.any(String)]);

  // a browser with a live session here keeps it, and nobody is made
  asked.length = 0;
  const has = await posted("chat.mind.example", { origin, cookie: "__Host-iterate-session=live" });
  expect([has.status, has.headers.getSetCookie()]).toEqual([204, []]);
  // another site's page, another host's page and a request with no Origin are refused
  for (const headers of [
    { origin: "https://evil.example" },
    { origin: "https://www.mind.example" },
    {},
  ] as Record<string, string>[])
    expect((await posted("chat.mind.example", headers)).status).toBe(403);
  expect(asked).toEqual([]);
  // a GET makes nobody
  const got = await mindHostResponse(
    new Request("https://chat.mind.example/.iterate/guest", { headers: { origin } }),
    deps,
    async () => new Response("the mind's own answer"),
  );
  expect(got.status).toBe(404);

  // a host whose app takes no guests: 404; at a bound: 429, with the issuer's facts recorded
  const other = await posted("www.mind.example", { origin: "https://www.mind.example" });
  expect([other.status, other.headers.getSetCookie()]).toEqual([404, []]);
  recorded.length = 0;
  const bound = await posted("chat.mind.example", { origin, "cf-connecting-ip": "192.0.2.9" });
  expect([bound.status, bound.headers.get("retry-after"), bound.headers.getSetCookie()]).toEqual([
    429,
    "600",
    [],
  ]);
  expect(recorded).toEqual([expect.any(String)]);
});
