// shares.ts — the Worker of ../shares.test.ts: the kernel (core-itx) with a loader, as the mind's
// own, and a repo of things. Its routes:
//   /member                              a member's session, as a page's has it
//   /share?path=&actor=&name=&method=&email=   a person's open of the share at `path`: over a
//                                        socket, the socket's main is what the thing's open()
//                                        answered; else what the open did, as JSON
//   /join?path=&secret=&actor=&name=     a person's join of a share's link, as JSON
//   /socket?path=&actor=&name=[&anon]   a person's socket of the share at `path`, as the host serves
//                                        it (`shareItxSession`), the upgrade stamped as the boundary
//                                        stamps it; `anon`: no one signed in
//   /block?actor=&unblock                the auth Worker's block of a person (or its end), as the mind
//                                        Worker appends its facts: the platform's own
//   /signed?path=                        a member's signed share/created at `path`, as the auth
//                                        Worker's answer is appended (core/mind-worker `Mind.append`)
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { newWebSocketRpcSession } from "capnweb";
import {
  contextAt,
  defineItxHost,
  joinShare,
  openShare,
  serveSession,
  shareItxSession,
} from "core-itx";
import type { Person } from "iterate/principal";
import { errorCode } from "iterate/lib";
import { z } from "zod";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  LOADER: WorkerLoader;
  /** ./share-asker-sdk.ts, bundled: the hosts and the sdk of the loaded code. */
  SDK: string;
  /** ./shares-thing.js, which the test reads. */
  THING: string;
  COMPATIBILITY_DATE: string;
};
const bindings = () => env as unknown as Env;

const TIP = "c0ffee0";
const repos = () => ({
  "/repos/things": { "thing.js": bindings().THING },
});

defineItxHost({
  firstPartyFacets: {},
  roots: {
    repos: {
      description: "the mind's repos",
      build: () => ({
        get: (repo: string) => ({
          tip: () => (repo in repos() ? TIP : null),
          files: ({ commitOid }: { commitOid: string }) =>
            commitOid === TIP ? repos()[repo as "/repos/things"] : null,
        }),
      }),
    },
  },
  signingSecret: async () => "the secret of a fixture",
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey, mainModule, invoke }) => {
      const files = z
        .record(z.string(), z.string())
        .parse(Array.isArray(source) ? await invoke(source as never) : source);
      const entry = mainModule ?? Object.keys(files)[0]!;
      const loaderId = JSON.stringify([entry, cacheKey ?? JSON.stringify(files)]);
      return {
        loaderId,
        load: () =>
          bindings().LOADER.get(loaderId, () => ({
            compatibilityDate: bindings().COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "main.js",
            modules: {
              "main.js": `import { hosts } from "./sdk.js";\nimport * as code from "./${entry}";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n`,
              "sdk.js": bindings().SDK,
              ...files,
            },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

const member = {
  principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
  via: { appPage: "mind.example" },
};

function personOf(searchParams: URLSearchParams): Person {
  const userId = searchParams.get("actor") || "";
  const name = searchParams.get("name") || "";
  const method = searchParams.get("method") || "guest";
  return method === "guest"
    ? { userId, name, email: "", method: "guest" }
    : { userId, name, email: searchParams.get("email") || "", method: method as "email" };
}

const outcome = (made: Promise<unknown>) =>
  made.then(
    () => ({ ok: true }),
    (error: unknown) => ({ refused: errorCode(error) ?? "", message: String(error) }),
  );

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const path = searchParams.get("path") || "";
    if (pathname === "/member")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    if (pathname === "/join")
      return Response.json(
        await outcome(
          joinShare({ path, secret: searchParams.get("secret") || "", person: personOf(searchParams) }),
        ),
      );
    if (pathname === "/block")
      return Response.json(
        await outcome(
          contextAt(`/users/${searchParams.get("actor")}`).invoke(
            [
              "itx",
              "builtins",
              [
                "append",
                {
                  type: searchParams.has("unblock")
                    ? "events.iterate.com/account/person-unblocked"
                    : "events.iterate.com/account/person-blocked",
                  payload: {},
                },
              ],
            ],
            [],
            { principal: null, platform: true },
          ),
        ),
      );
    if (pathname === "/signed") {
      const payload = await request.json();
      return Response.json(
        await outcome(
          contextAt(path).invoke(
            ["itx", "builtins", ["append", { type: "events.iterate.com/share/created", payload }]],
            [],
            {
              principal: null,
              platform: true,
              signer: { principal: member.principal, key: "key_1", member: true },
            },
          ),
        ),
      );
    }
    if (pathname === "/socket") {
      const host = "https://mind.example";
      const headers = new Headers({ upgrade: "websocket", origin: host });
      if (!searchParams.has("anon")) {
        headers.set("x-itx-person", JSON.stringify(personOf(searchParams)));
        headers.set("x-itx-expires", String(Math.floor(Date.now() / 1000) + 3600));
      }
      return shareItxSession({
        ctx: this.ctx,
        request: new Request(`${host}/.iterate/itx?share=${encodeURIComponent(path)}`, { headers }),
        path,
      });
    }
    if (pathname !== "/share") return new Response("no such route", { status: 404 });
    const opened = openShare({ ctx: this.ctx, path, person: personOf(searchParams) });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return Response.json(await outcome(opened));
    const { main } = await opened;
    const pair = new WebSocketPair();
    pair[1].accept();
    newWebSocketRpcSession(pair[1], main as never);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}
