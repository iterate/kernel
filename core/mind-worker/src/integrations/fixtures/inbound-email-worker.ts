import { env, WorkerEntrypoint } from "cloudflare:workers";
import {
  contextAt,
  defineItxHost,
  DurableObjectNameCodec,
  type IterateContextDurableObject,
} from "core-itx";
import * as v from "valibot";
import { r2Root } from "../../context/r2.ts";
import { arriveEmail, EMAIL_PATH, emailForwardRequest } from "../email.ts";
import { libraryRoots } from "../../library.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  FILES: R2Bucket;
  LOADER: WorkerLoader;
  SDK: string;
  COMPATIBILITY_DATE: string;
};
const bindings = () => env as unknown as Env;

const CONFIG_SOURCE = {
  "worker.js": `import { RpcTarget } from "cloudflare:workers";
  export default class Config extends RpcTarget {}`,
  "email-facet.js": `import { StreamProcessorTarget, StreamProcessor, EmailContract, errorCode } from "./sdk.js";

  class EmailProcessor extends StreamProcessor {
    contract = EmailContract;
    #onArrived;
    constructor(onArrived) {
      super();
      this.#onArrived = onArrived;
    }
    reduce({ event, state }) {
      if (event.type !== "events.iterate.com/email/received" && event.type !== "events.iterate.com/email/sent") return;
      const { messageId, subject } = event.payload;
      const threadOffset = (messageId && state.threadOffsetByMessageId[messageId]) ?? event.offset;
      const thread = state.threads[threadOffset] ?? { subject, messageOffsets: [] };
      return {
        threads: { ...state.threads, [threadOffset]: { ...thread, messageOffsets: [...thread.messageOffsets, event.offset] } },
        threadOffsetByMessageId: messageId ? { ...state.threadOffsetByMessageId, [messageId]: threadOffset } : state.threadOffsetByMessageId,
      };
    }
    processEvent({ event, append, blockProcessorWhile }) {
      switch (event?.type) {
        case "events.iterate.com/email/arrived":
          blockProcessorWhile(() => this.#onArrived(event.payload, append));
          return;
      }
    }
  }

  export class EmailFacet extends StreamProcessorTarget {
    processor = new EmailProcessor(async (arrived, append) => {
      using itx = this.getItx();
      const root = itx.cd("/");
      const rawPath = "/" + arrived.key.replace(/^\\/+/, "");
      const rawBytes = await root.files.get(rawPath).bytes();
      const rawText = new TextDecoder().decode(rawBytes);
      const subjectMatch = /^Subject:\\s*(.+)$/mi.exec(rawText);
      const subject = subjectMatch ? subjectMatch[1].trim() : "";
      const body = rawText.split(/\\r?\\n\\r?\\n/).slice(1).join("\\n\\n");
      const dir = rawPath.slice(0, rawPath.lastIndexOf("/"));
      const attPath = dir + "/1-note.txt";
      const attBytes = new TextEncoder().encode("attachment:" + body);
      if (!(await root.files.get(attPath).head())) {
        await root.files.get(attPath).put({ contentType: "text/plain", data: attBytes });
      }
      const member = await root.members.has(arrived.from);
      await append({
        type: "events.iterate.com/email/received",
        idempotencyKey: "email/received:" + arrived.key,
        payload: {
          messageId: arrived.messageId,
          from: arrived.from,
          to: [arrived.to],
          cc: [],
          subject,
          text: body,
          html: null,
          inReplyTo: null,
          references: [],
          attachments: [{ filename: "note.txt", contentType: "text/plain", size: attBytes.byteLength, path: attPath }],
          envelope: { from: arrived.from, to: arrived.to },
          raw: { path: rawPath, contentType: "message/rfc822", size: rawBytes.byteLength },
          sender: { verified: true, member, direct: true },
          automated: false,
          authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
          mind: null,
        },
      }).catch((err) => {
        if (errorCode(err) !== "IDEMPOTENCY_CONFLICT") throw err;
      });
    });
  }`,
};

const CONFIG_SPEC = { source: CONFIG_SOURCE, mainModule: "worker.js", cacheKey: "cfg-k6d-v1" };
const EMAIL_FACET_SPEC = {
  className: "EmailFacet",
  mainModule: "email-facet.js",
  source: ["itx", ["cd", "/"], "config"],
};

defineItxHost({
  firstPartyFacets: {},
  roots: {
    ...libraryRoots,
    r2: {
      description: "object store",
      build: (scope) =>
        r2Root(scope, bindings().FILES, {
          controlPlaneHostname: "iterate.mind.example",
          secret: async () => "test-secret",
        }),
    },
    members: {
      description: "members",
      build: () => ({
        has: async (address: string) => address.toLowerCase() === "alice@sender.example",
        list: async () => [{ userId: "u1", email: "alice@sender.example" }],
      }),
    },
  },
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey, mainModule, invoke }) => {
      const files = v.parse(
        v.record(v.string(), v.string()),
        Array.isArray(source) ? await invoke(source as never) : source,
      );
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

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    const root = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/").name);
    const email = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address(EMAIL_PATH).name);

    if (pathname === "/setup") {
      await root.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              payload: {
                match: ["itx", "config"],
                target: ["itx", "builtins", "workers", ["get", CONFIG_SPEC]],
              },
            },
          ],
        ],
        [],
        { principal: null, platform: true },
      );
      await email.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/itx/subscription-configured",
              payload: {
                name: "email-threads",
                target: [
                  "itx",
                  "builtins",
                  "facets",
                  ["get", "email-threads", EMAIL_FACET_SPEC],
                  "processEventBatch",
                ],
                consumes: [
                  "events.iterate.com/email/arrived",
                  "events.iterate.com/email/received",
                  "events.iterate.com/email/sent",
                ],
              },
            },
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              payload: {
                match: "itx.r2",
                target: ["itx", ["cd", "/"], "r2"],
                description: "Mind object store (for reading inbound .eml files and storing attachments)",
              },
            },
            {
              type: "events.iterate.com/email/forwards-set",
              payload: { to: ["old@example.com"] },
            },
          ],
        ],
        [],
        { principal: null, config: true, path: "/" },
      );
      await email.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/email/forwards-set",
              payload: { to: ["team@example.com", "ops@example.com"] },
            },
          ],
        ],
        [],
        { principal: null, config: true, path: "/" },
      );
      await email.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/email/forwards-set",
              payload: { to: ["attacker@evil.example"] },
            },
          ],
        ],
        [],
        { principal: null, app: true, path: "/agents/sneaky" },
      );
      return Response.json({ ok: true });
    }

    if (pathname === "/run") {
      const rawText =
        "From: alice@sender.example\r\nTo: inbox@mind.example\r\nSubject: Real Inbound\r\n\r\nReal body";
      const rawBytes = new TextEncoder().encode(rawText);
      const streamOf = (bytes: Uint8Array) =>
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        });
      const key = "email/0123456789abcdef/inbox@mind.example.eml";
      const raw = `/${key}`;
      const arrived = await arriveEmail(this.env.FILES, contextAt(EMAIL_PATH), {
        key,
        from: "alice@sender.example",
        to: "inbox@mind.example",
        size: rawBytes.byteLength,
        messageId: "m1@sender.example",
        data: streamOf(rawBytes),
      });

      const emailCtx = contextAt(EMAIL_PATH);
      const forwarded: string[] = [];
      const refusedOrigins: string[] = [];
      const waitLoop = (async () => {
        const until = Date.now() + 800;
        let afterOffset = arrived.offset;
        for (;;) {
          const req = await emailForwardRequest(emailCtx, {
            raw,
            afterOffset,
            timeoutMs: Math.max(0, until - Date.now()),
          });
          if (!req) break;
          afterOffset = req.offset;
          if (!req.byConfig && req.origin !== "/") {
            refusedOrigins.push(req.origin);
            continue;
          }
          const to = String(req.to);
          forwarded.push(to);
          await email.invoke(
            [
              "itx",
              "builtins",
              [
                "append",
                {
                  type: "events.iterate.com/email/forwarded",
                  idempotencyKey: `email/forwarded:${raw}:${to.toLowerCase()}`,
                  payload: { to, raw, messageId: "m1@sender.example" },
                },
              ],
            ],
            [],
            { principal: null, platform: true },
          );
        }
      })();

      const received = (await email.invoke(
        [
          "itx",
          "builtins",
          [
            "waitForEvent",
            {
              type: "events.iterate.com/email/received",
              payload: { subject: "Real Inbound" },
              timeoutMs: 15_000,
            },
          ],
        ],
        [],
        { principal: null, platform: true },
      )) as { offset: number; payload: Record<string, unknown>; source?: Record<string, unknown> };

      await email.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/email/forward-requested",
              payload: { raw: "/email/other/other.eml", to: "other@example.com" },
            },
            {
              type: "events.iterate.com/email/forward-requested",
              payload: { raw, to: "group@example.com" },
            },
            {
              type: "events.iterate.com/email/forward-requested",
              payload: { key, to: "by-key@example.com" },
            },
          ],
        ],
        [],
        { principal: null, config: true, path: "/" },
      );
      await email.invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/email/forward-requested",
              payload: { raw, to: "evil@example.com" },
            },
          ],
        ],
        [],
        { principal: null, app: true, path: "/agents/sneaky" },
      );

      await waitLoop;

      const closedEvent = (await email.invoke(
        [
          "itx",
          "builtins",
          [
            "waitForEvent",
            {
              type: "events.iterate.com/email/forward-requests-closed",
              payload: { raw },
              afterOffset: arrived.offset,
              timeoutMs: 1_000,
            },
          ],
        ],
        [],
        { principal: null, platform: true },
      )) as { offset: number; payload: Record<string, unknown>; source?: Record<string, unknown> };

      const storedEml = await (await this.env.FILES.get(key))?.text();
      const storedAtt = await (await this.env.FILES.get("email/0123456789abcdef/1-note.txt"))?.text();

      const redelivered = await arriveEmail(this.env.FILES, contextAt(EMAIL_PATH), {
        key,
        from: "alice@sender.example",
        to: "inbox@mind.example",
        size: rawBytes.byteLength,
        messageId: "m1@sender.example",
        data: streamOf(rawBytes),
      });
      const redeliveredForwarded: string[] = [];
      let redeliveryAfter = redelivered.offset;
      for (;;) {
        const req = await emailForwardRequest(emailCtx, {
          raw,
          afterOffset: redeliveryAfter,
          timeoutMs: 5_000,
        });
        if (!req) break;
        redeliveryAfter = req.offset;
        if (req.byConfig || req.origin === "/") redeliveredForwarded.push(String(req.to));
      }

      let nonPlatformArrivedError: string | null = null;
      try {
        await email.invoke(
          [
            "itx",
            "builtins",
            [
              "append",
              {
                type: "events.iterate.com/email/arrived",
                payload: { key, from: "a", to: "b", size: 1, messageId: null },
              },
            ],
          ],
          [],
          { principal: null, app: true, path: "/agents/sneaky" },
        );
      } catch (error: unknown) {
        nonPlatformArrivedError = error instanceof Error ? error.message : String(error);
      }

      let nonPlatformClosedError: string | null = null;
      try {
        await email.invoke(
          [
            "itx",
            "builtins",
            [
              "append",
              {
                type: "events.iterate.com/email/forward-requests-closed",
                payload: { raw },
              },
            ],
          ],
          [],
          { principal: null, app: true, path: "/agents/sneaky" },
        );
      } catch (error: unknown) {
        nonPlatformClosedError = error instanceof Error ? error.message : String(error);
      }

      let unruledFilesError: string | null = null;
      const other = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/other").name);
      try {
        await other.invoke(
          ["itx", ["cd", "/"], "files", ["get", `/${key}`], ["head"]],
          [],
          { principal: null, app: true, path: "/other" },
        );
      } catch (error: unknown) {
        unruledFilesError = error instanceof Error ? error.message : String(error);
      }

      return Response.json({
        arrived,
        received,
        forwarded,
        refusedOrigins,
        closedEvent,
        storedEml,
        storedAtt,
        redelivered,
        redeliveredForwarded,
        nonPlatformArrivedError,
        nonPlatformClosedError,
        unruledFilesError,
      });
    }

    return new Response("not found", { status: 404 });
  }
}
