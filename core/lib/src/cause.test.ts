import { expect, test } from "vitest";
import { arrivalsBeginChains, carryCauseOnFetch, currentCause, runCausedBy } from "./cause.ts";

test("in loaded code a chain begins where a socket's frame arrives, and nowhere the code picks", async () => {
  carryCauseOnFetch();
  expect((globalThis as Record<symbol, unknown>)[Symbol.for("iterate.cause")]).toBeUndefined();

  const socket = new EventTarget();
  arrivalsBeginChains(socket);
  const heard: unknown[] = [];
  const listener = () => {
    heard.push(currentCause());
    return new Promise<void>((later) =>
      setTimeout(() => later(void heard.push(currentCause())), 0),
    );
  };
  const reaction = { chain: "a reaction", depth: 9 };
  runCausedBy(reaction, () => socket.addEventListener("message", listener));
  socket.dispatchEvent(new Event("message"));
  // a reaction runs meanwhile: the timer the listener set is still no part of it
  runCausedBy(reaction, () => {});
  await new Promise((later) => setTimeout(later, 5));
  expect(heard).toEqual([undefined, undefined]);

  socket.removeEventListener("message", listener);
  socket.dispatchEvent(new Event("message"));
  expect(heard).toHaveLength(2);
});
