// Rate limit & payload size bounds for calls made by a signed-in person through their one-context view.
import { codedError } from "iterate/lib";

// WHAT ONE PERSON CAN ASK OF A CONTEXT THROUGH THEIR VIEW (../person-context.ts), the two numbers
// together: 1,200 calls of a person method a minute, each with arguments of at most 8 MiB of JSON
// (the ceiling of one event, ../stream/stream.ts `EVENT_BODY_MAX_CHARS`, which is the bound on a
// message through the view). So one person can make a context parse about 10 GiB a minute.
// THE COUNT WAS 120 until 3 Dec 2026. A guest of a meeting on a canvas keeps the canvas in step
// through person methods of the canvas's facet (a push of their changes, a pull of the others'),
// on the same socket and the same count as the call's own methods: 2 calls a second made the
// canvas a second and more late for a guest. 20 a second is what a canvas in step and a call
// take together (Jonas, 3 Dec 2026, in a coding session, of guests on that canvas: "if you need
// a core change, just let's get it, get it going").
export const PERSON_CALLS_PER_MINUTE = 1_200;
export const PERSON_METHOD_MAX_CHARS = 8 * 1024 * 1024;

/** THE COUNT OF A PERSON'S CALLS, by the minute, in memory. Two places hold one each:
 *  - the context's object (./facet-host.ts), by person: every socket that a person holds to a
 *    context calls through that one object, so this count is exact, for all person methods of
 *    the context together, and is taken before a facet is started or asked anything;
 *  - a person's view (../person-context.ts), for its one socket: taken before the view reads the
 *    arguments, so a call over the count costs the Worker no JSON walk and no signature.
 *  No write and no await. An eviction forgets a count. */
export class PersonCallCount {
  #minute = 0;
  readonly #calls = new Map<string, number>();
  /** Counts one call of `actor` on the context at `path`, and refuses it over the count. */
  count(actor: string, path: string): void {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.#minute) this.#calls.clear();
    this.#minute = minute;
    const calls = (this.#calls.get(actor) ?? 0) + 1;
    this.#calls.set(actor, calls);
    if (calls > PERSON_CALLS_PER_MINUTE)
      throw codedError(
        "PERSON_CALL_LIMIT",
        `more than ${PERSON_CALLS_PER_MINUTE} calls of a person's methods on ${path} in one minute: ask again in the next minute`,
      );
  }
}
