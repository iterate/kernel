// What a sandbox's log holds of a request that its filter refused (./failed-requests.ts): Codex's
// WebSocket handshake, refused by a filter that let `POST` alone through, was printed as OpenAI's
// 403, and the log said nothing of it.
import { SANDBOX_REQUEST_REFUSED_HEADER } from "iterate/mind-api";
import { expect, test } from "vitest";
import { SandboxContract } from "./contract.ts";
import {
  FAILED_REQUESTS_PER_RUN,
  failedRequestOf,
  FailedRequestsOfARun,
  SandboxRequestFailed,
} from "./failed-requests.ts";

const RESPONSES = "https://api.openai.com/v1/responses";
const handshake = () =>
  new Request(`${RESPONSES}?token=in-a-query`, { headers: { upgrade: "WebSocket" } });

test("a handshake that the filter refuses with its header is recorded as the filter's refusal: a GET, an upgrade, the address with no query", () => {
  const refusal = new Response("refused by this sandbox's egress filter", {
    status: 403,
    headers: { [SANDBOX_REQUEST_REFUSED_HEADER]: "only POST /v1/responses" },
  });
  const failed = failedRequestOf(handshake(), refusal);
  expect(failed).toEqual({
    method: "GET",
    url: RESPONSES,
    upgrade: true,
    status: 403,
    refused: "only POST /v1/responses",
  });
  // the log takes it as the contract's fact
  const fact = SandboxContract.events["events.iterate.com/sandbox/request-failed"];
  expect(fact.payloadSchema).toBe(SandboxRequestFailed);
  const whole = { ...failed, filter: "the rule for itx.fetch at /box" };
  expect(SandboxRequestFailed.parse(whole)).toEqual(whole);
});

test("a 403 with no word of the filter is recorded without `refused`: the filter or the service answered", () => {
  expect(failedRequestOf(handshake(), new Response("no", { status: 403 }))).toEqual({
    method: "GET",
    url: RESPONSES,
    upgrade: true,
    status: 403,
  });
});

test("a path segment that could be a secret is not kept: a token in a path stays off the log", () => {
  const refused = () => new Response("no", { status: 403 });
  const urlOf = (address: string) => failedRequestOf(new Request(address), refused())?.url;
  // an obvious fake, in the place where a bot's token goes
  const bot = "https://api.telegram.example/bot000000000:FAKEfake0000FAKEfake0000/sendMessage";
  expect(urlOf(bot)).toBe("https://api.telegram.example/<hidden>/sendMessage");
  expect(urlOf("https://files.example/v1/00000000-0000-4000-8000-00000000abcd")).toBe(
    "https://files.example/v1/<hidden>",
  );
  // a name is kept: words alone, or short
  expect(urlOf("https://git.example/repos/config-template/info/refs")).toBe(
    "https://git.example/repos/config-template/info/refs",
  );
  expect(urlOf("https://api.example/v1/a-long-name-of-words-alone/gpt-6.2-sol")).toBe(
    "https://api.example/v1/a-long-name-of-words-alone/gpt-6.2-sol",
  );
});

test("an answer that is no failure is not recorded; a marked one is, whatever its status", () => {
  const post = () => new Request(RESPONSES, { method: "POST", body: "{}" });
  expect(failedRequestOf(post(), new Response("{}"))).toBeNull();
  expect(failedRequestOf(post(), new Response(null, { status: 304 }))).toBeNull();
  expect(failedRequestOf(post(), new Response(null, { status: 399 }))).toBeNull();
  expect(failedRequestOf(post(), new Response("", { status: 400 }))).toMatchObject({
    method: "POST",
    upgrade: false,
    status: 400,
  });
  const marked = new Response("{}", { headers: { [SANDBOX_REQUEST_REFUSED_HEADER]: "a stub" } });
  expect(failedRequestOf(post(), marked)).toMatchObject({ status: 200, refused: "a stub" });
});

test("a request that got no answer is recorded with what the call threw, cut to a length", () => {
  const failed = failedRequestOf(handshake(), { error: new Error("x".repeat(1000)) });
  expect(failed).toMatchObject({ method: "GET", url: RESPONSES, upgrade: true });
  expect(failed?.status).toBeUndefined();
  expect(failed?.error?.length).toBeLessThan(320);
});

test("an address that the thrown error quotes loses its query and its secret segments", () => {
  const thrown = new Error(
    "no answer from https://api.example/v1/items?token=fake-in-a-query (and wss://s.example/bot000000000:FAKEfake0000FAKEfake0000/x)",
  );
  expect(failedRequestOf(handshake(), { error: thrown })?.error).toBe(
    "Error: no answer from https://api.example/v1/items (and wss://s.example/<hidden>/x)",
  );
});

test("one fact for each distinct request of a run, up to the limit, and a new run records again", () => {
  const run = new FailedRequestsOfARun();
  const refused = { method: "GET", url: RESPONSES, upgrade: true, status: 403 };
  expect(run.first(refused)).toBe(true);
  // the tool tries again
  expect(run.first({ ...refused })).toBe(false);
  // the same address by another method, with another status, or now with the filter's word
  expect(run.first({ ...refused, method: "POST", upgrade: false })).toBe(true);
  expect(run.first({ ...refused, status: 401 })).toBe(true);
  expect(run.first({ ...refused, refused: "why" })).toBe(true);
  expect(run.first({ ...refused, refused: "said another way" })).toBe(false);
  for (let n = 0; n < FAILED_REQUESTS_PER_RUN; n++)
    run.first({ ...refused, url: `${RESPONSES}/${n}` });
  expect(run.first({ ...refused, url: `${RESPONSES}/one-more` })).toBe(false);
  // a container that starts or stops
  run.clear();
  expect(run.first(refused)).toBe(true);
});
