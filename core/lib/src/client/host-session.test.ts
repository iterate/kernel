import { expect, test } from "vitest";
import { hasMemberHint, hostSession } from "./host-session.ts";

/** A browser whose three answers are `answers`, in order, and the requests it sent. */
function browserOf(cookies: string, answers: Response[]) {
  const sent: { url: string; credentials?: string; body: string }[] = [];
  return {
    sent,
    cookies,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        credentials: init?.credentials,
        body: String(init?.body ?? ""),
      });
      return answers.shift() || new Response(null, { status: 500 });
    }) as typeof fetch,
  };
}

test("the hint is the cookie's own pair, and no other name that ends with it", () => {
  expect(hasMemberHint("a=1; iterate-member=1")).toBe(true);
  for (const cookies of ["", "iterate-member=0", "not-iterate-member=1", "iterate-member=10"])
    expect(hasMemberHint(cookies), cookies).toBe(false);
});

test("with no hint nothing is asked; with one, the issuer is asked with the browser's cookies and the code goes to this host", async () => {
  const none = browserOf("", []);
  expect(await hostSession(none)).toBe(false);
  expect(none.sent).toEqual([]);

  const member = browserOf("iterate-member=1", [
    Response.json({ ask: "https://iterate.mind.example/host-code", challenge: "a-challenge" }),
    Response.json({ code: "a-code" }),
    new Response(null, { status: 204 }),
  ]);
  expect(await hostSession(member)).toBe(true);
  expect(member.sent).toEqual([
    { url: "/.iterate/host-code/begin", credentials: undefined, body: "" },
    {
      url: "https://iterate.mind.example/host-code",
      credentials: "include",
      body: "challenge=a-challenge",
    },
    { url: "/.iterate/host-code", credentials: undefined, body: '{"code":"a-code"}' },
  ]);
});

test("a host that has a session says so at once, and a hint that the issuer refuses costs two requests", async () => {
  const has = browserOf("iterate-member=1", [new Response(null, { status: 204 })]);
  expect(await hostSession(has)).toBe(true);
  expect(has.sent).toHaveLength(1);

  const forged = browserOf("iterate-member=1", [
    Response.json({ ask: "https://iterate.mind.example/host-code", challenge: "a-challenge" }),
    Response.json({ error: "no_member" }, { status: 401 }),
  ]);
  expect(await hostSession(forged)).toBe(false);
  expect(forged.sent).toHaveLength(2);
});

/** A host and its issuer with one cookie jar, as the tabs of one browser share it: a begin
 *  replaces the verifier, a code is taken with the verifier of its own begin alone, and a refusal
 *  leaves the jar as it was. */
function hostOf() {
  const jar: { verifier?: number; session?: true } = {};
  const redeemed: string[] = [];
  let begins = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    await Promise.resolve();
    if (String(input) === "/.iterate/host-code/begin") {
      if (jar.session) return new Response(null, { status: 204 });
      jar.verifier = ++begins;
      return Response.json({ ask: "https://iterate.mind.example/host-code", challenge: begins });
    }
    if (String(input) === "/.iterate/host-code") {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      if (code !== `code-${jar.verifier}`) return new Response(null, { status: 403 });
      redeemed.push(code);
      delete jar.verifier;
      jar.session = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ code: `code-${new URLSearchParams(String(init?.body)).get("challenge")}` });
  };
  return { fetch, redeemed, begins: () => begins };
}

test("two tabs that ask at once both get the session, and one code is taken: by a lock where the browser has one, and by one more try where it has none", async () => {
  const bare = hostOf();
  const tab = { cookies: "iterate-member=1", fetch: bare.fetch };
  expect(await Promise.all([hostSession(tab), hostSession(tab)])).toEqual([true, true]);
  // the second begin replaced the first tab's verifier, whose code was refused
  expect(bare.redeemed).toEqual(["code-2"]);

  const locked = hostOf();
  let held: Promise<unknown> = Promise.resolve();
  const alone = (asked: () => Promise<boolean>) => {
    const answer = held.then(asked);
    held = answer;
    return answer;
  };
  const lockedTab = { cookies: "iterate-member=1", fetch: locked.fetch, alone };
  expect(await Promise.all([hostSession(lockedTab), hostSession(lockedTab)])).toEqual([true, true]);
  expect(locked.redeemed).toEqual(["code-1"]);
  expect(locked.begins()).toBe(1);
});

test("a host that refuses the code twice is asked no third time", async () => {
  const answers = () => [
    Response.json({ ask: "https://iterate.mind.example/host-code", challenge: "a-challenge" }),
    Response.json({ code: "a-code" }),
    new Response(null, { status: 403 }),
  ];
  const refused = browserOf("iterate-member=1", [...answers(), ...answers(), ...answers()]);
  expect(await hostSession(refused)).toBe(false);
  expect(refused.sent).toHaveLength(6);
});
