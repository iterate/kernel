// THE BIRTH'S STATUS AS A STREAM (./birth-stream.ts): what stands now, then each try's end, until
// the mind is created; a wait that times out keeps the stream open and says nothing.
import { codedError } from "iterate/lib";
import { expect, test } from "vitest";
import { type BirthSource, birthStatusResponse } from "./birth-stream.ts";

const request = new Request("https://app.example.org/.iterate/birth");

function sourceOf(
  creation: Awaited<ReturnType<BirthSource["creation"]>>,
  events: (Awaited<ReturnType<BirthSource["next"]>> | "timeout")[],
) {
  const asked: number[] = [];
  let started = 0;
  const source: BirthSource = {
    start: async () => (started += 1),
    creation: async () => creation,
    next: async (afterOffset) => {
      asked.push(afterOffset);
      const event = events.shift();
      if (!event) throw new Error("no more");
      if (event === "timeout") throw codedError("WAIT_TIMEOUT", "none yet");
      return event;
    },
  };
  return { source, asked, started: () => started };
}

test("a birth that failed once and then holds: the stream says each step, after the offset it read, and ends at `created`", async () => {
  const { source, asked, started } = sourceOf({ status: "requested", offset: 4 }, [
    { type: "events.iterate.com/mind/create-failed", offset: 9, payload: { error: "no repo" } },
    "timeout",
    { type: "events.iterate.com/mind/created", offset: 12 },
  ]);
  const answer = birthStatusResponse(request, source);
  expect(answer.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(await answer.text()).toBe(
    [
      `data: {"status":"requested"}`,
      `data: {"status":"failed","error":"no repo"}`,
      ": waiting",
      `data: {"status":"created"}`,
      "",
    ].join("\n\n"),
  );
  expect({ asked, started: started() }).toEqual({ asked: [4, 9, 9], started: 1 });
});

test("a mind born already: one line and the end; one not asked for yet says unborn; a POST is refused", async () => {
  const born = sourceOf({ status: "created", offset: 3 }, []);
  expect(await birthStatusResponse(request, born.source).text()).toBe(
    `data: {"status":"created"}\n\n`,
  );
  expect(born.asked).toEqual([]);
  const unborn = sourceOf(null, []);
  const text = await birthStatusResponse(request, unborn.source, { lastsMs: 0 }).text();
  expect(text).toBe(`data: {"status":"unborn"}\n\n`);
  expect(
    birthStatusResponse(new Request(request, { method: "POST" }), unborn.source).status,
  ).toBe(405);
});
