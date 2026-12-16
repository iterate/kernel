// EACH CALL OF A SESSION BEGINS ITS OWN CAUSE CHAIN. A session lives for as long as its socket,
// and whoever reads a cause as "when this began" (an agent that counts an input as from outside
// only when its chain began later than the newest it has seen) must see a person's second message
// as a new beginning.
import { expect, test } from "vitest";
import type { Caller } from "./caller.ts";
import { newChain } from "./cause.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { IterateContextRpcTarget, type IterateContextNamespace } from "./iterate-context.ts";
import { SessionTeardown } from "./session.ts";

/** A mind whose contexts record the caller of each call. */
function recorded() {
  const callers: { path: string; caller: Caller }[] = [];
  const namespace = {
    getByName: (name: string) => ({
      invokeSafe: async (_expression: unknown, _args: unknown, caller: Caller) => {
        callers.push({ path: DurableObjectNameCodec.parse(name).path, caller });
        return { ok: true, data: null };
      },
    }),
  } as unknown as IterateContextNamespace;
  const handle = (caller: Caller, callChain?: string) =>
    new IterateContextRpcTarget(
      namespace,
      DurableObjectNameCodec.address("/"),
      new SessionTeardown(),
      () => {},
      caller,
      undefined,
      false,
      undefined,
      callChain,
    );
  return { callers, handle };
}

test("two calls of one session carry two cause chains, each named after the session, and what the session is on behalf of stays", async () => {
  const { callers, handle } = recorded();
  const opened = { ...newChain("a person's session"), onBehalfOf: "a signed token" };
  const session = handle({ principal: null, cause: opened }, "a person's session");
  await session.invoke(["itx", "whoami"]);
  await new Promise((later) => setTimeout(later, 5));
  await session.invoke(["itx", "whoami"]);
  await session.cd("/visitors/one").invoke(["itx", "whoami"]);

  const causes = callers.map(({ caller }) => caller.cause!);
  expect(callers.map(({ path }) => path)).toEqual(["/", "/", "/visitors/one"]);
  expect(new Set([opened.chain, ...causes.map(({ chain }) => chain)]).size).toBe(4);
  for (const cause of causes) {
    expect(cause.chain).toMatch(/ with a person's session ~/);
    expect(cause.depth).toBe(0);
    expect(cause.onBehalfOf).toBe("a signed token");
  }
  // the second call began later than the first: its chain says so
  expect(Date.parse(causes[1]!.chain.split(" with ")[0]!)).toBeGreaterThan(Date.parse(causes[0]!.chain.split(" with ")[0]!));
});

test("a handle that is no session's carries its caller's one cause on every call", async () => {
  const { callers, handle } = recorded();
  const cause = newChain("loaded code");
  const loaded = handle({ principal: null, cause });
  await loaded.invoke(["itx", "whoami"]);
  await loaded.cd("/agents/main").invoke(["itx", "whoami"]);
  expect(callers.map(({ caller }) => caller.cause)).toEqual([cause, cause]);
});

test("a session reaches each gadget at one public path with its own caller stamp", async () => {
  const { callers, handle } = recorded();
  const session = handle({ principal: null, grant: "grant" });
  await session.cd("/gadgets/live/clients.note").invoke(["itx", "whoami"]);
  await session.cd("/gadgets/clients.note").invoke(["itx", "whoami"]);
  expect(() => session.cd("/devices/clients.note")).toThrow();
  expect(callers).toMatchObject([
    { path: "/gadgets/live/clients.note", caller: { grant: "grant" } },
    { path: "/gadgets/clients.note", caller: { grant: "grant" } },
  ]);
});
