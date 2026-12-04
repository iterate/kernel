// person-threads.ts — a person's view of one context and its threads (core/itx/src/
// person-context.ts, THE THREADS UNDER IT), run in workerd by ../person-threads.test.ts. One Worker
// that runs the kernel (core-itx) and ends two kinds of session in itself:
//   /member   a member's, as a page's `/itx` has it
//   /guest    a guest's view of `ROOM`, as the platform serves it after an app's answer
//             (`personItxSession`): `?threads=1` as the answer says threads, `?admits=<facet>` as
//             it names a facet
// The host says which contexts were born (`/born`): the kernel asks it for the birth events of
// each one, in the batch of its birth record.
import { WorkerEntrypoint } from "cloudflare:workers";
import { defineItxHost, serveSession } from "core-itx";
import { personItxSession } from "../../../../itx/src/person-context.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

const ROOM = "/rooms/a";
const HOST = "https://meet.example";

// every context of the fixture runs in this isolate
const born: string[] = [];

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  birthEvents: (path) => {
    born.push(path);
    return [];
  },
});

const member = { principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" } };
const guest = { userId: "user_guest_1", email: "", method: "guest", name: "Bob" };

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/born") return Response.json(born);
    if (pathname === "/member")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    if (pathname === "/guest")
      // the request as the boundary stamps a guest's upgrade from the app's own page
      return personItxSession({
        ctx: this.ctx,
        request: new Request(`${HOST}/itx`, {
          headers: {
            upgrade: "websocket",
            origin: HOST,
            "x-itx-person": JSON.stringify(guest),
            "x-itx-expires": String(Math.floor(Date.now() / 1000) + 3600),
          },
        }),
        path: ROOM,
        admits: searchParams.get("admits"),
        threads: searchParams.has("threads"),
      });
    return new Response("no such route", { status: 404 });
  }
}
