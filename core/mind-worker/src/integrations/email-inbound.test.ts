import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);

async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [here(entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  return result.outputFiles[0]!.text;
}

test(
  "arriveEmail + emailForwardRequest waits for config forward-requested (raw or key), forwards, records email/forwarded + closed, and skips on redelivery",
  { timeout: 60_000 },
  async () => {
    const [worker, sdk] = await Promise.all([
      bundled("./fixtures/inbound-email-worker.ts"),
      bundled("./fixtures/inbound-email-sdk.ts"),
    ]);
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "mind",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm" as const, contents: worker } },
            },
            env: {
              CONTEXTS: {
                type: "durable-object",
                worker: "mind",
                exportName: "IterateContextDurableObject",
              },
              FILES: { type: "r2" },
              CF_VERSION_METADATA: { type: "version-metadata" },
              LOADER: { type: "worker-loader" },
              SDK: { type: "text", value: sdk },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
            },
            exports: {
              IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
              ItxEntrypoint: { type: "worker" },
            },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      expect(await (await runtime.dispatchFetch("http://mind.example/setup")).json()).toEqual({
        ok: true,
      });
      const result = (await (await runtime.dispatchFetch("http://mind.example/run")).json()) as {
        arrived: { offset: number; forwardTo: string[]; alreadyForwarded: string[] };
        received: { offset: number; payload: Record<string, unknown>; source?: Record<string, unknown> };
        forwarded: string[];
        refusedOrigins: string[];
        closedEvent: { offset: number; payload: Record<string, unknown>; source?: Record<string, unknown> };
        storedEml: string | null;
        storedAtt: string | null;
        redelivered: { offset: number; forwardTo: string[]; alreadyForwarded: string[] };
        redeliveredForwarded: string[];
        nonPlatformArrivedError: string | null;
        nonPlatformClosedError: string | null;
        unruledFilesError: string | null;
      };

      expect(result.arrived).toEqual({
        offset: expect.any(Number),
        forwardTo: ["team@example.com", "ops@example.com"],
        alreadyForwarded: [],
      });
      expect(result.storedEml).toContain("Subject: Real Inbound");
      expect(result.storedAtt).toBe("attachment:Real body");
      expect(result.received.payload).toMatchObject({
        messageId: "m1@sender.example",
        from: "alice@sender.example",
        to: ["inbox@mind.example"],
        subject: "Real Inbound",
        text: "Real body",
        raw: { path: "/email/0123456789abcdef/inbox@mind.example.eml", contentType: "message/rfc822" },
        sender: { verified: true, member: true, direct: true },
        attachments: [
          {
            filename: "note.txt",
            contentType: "text/plain",
            path: "/email/0123456789abcdef/1-note.txt",
          },
        ],
      });
      expect(result.received.source?.origin).toBe("/integrations/email");
      expect(result.forwarded).toEqual(["group@example.com", "by-key@example.com"]);
      expect(result.refusedOrigins).toEqual(["/agents/sneaky"]);
      expect(result.closedEvent.payload).toEqual({
        raw: "/email/0123456789abcdef/inbox@mind.example.eml",
        key: "email/0123456789abcdef/inbox@mind.example.eml",
      });
      expect(result.closedEvent.source?.platform).toBe(true);
      expect(result.redelivered).toEqual({
        offset: result.arrived.offset,
        forwardTo: ["team@example.com", "ops@example.com"],
        alreadyForwarded: ["group@example.com", "by-key@example.com"],
      });
      expect(result.redeliveredForwarded).toEqual([]);
      expect(result.nonPlatformArrivedError).toMatch(/platform's own/);
      expect(result.nonPlatformClosedError).toMatch(/platform's own/);
      expect(result.unruledFilesError).toMatch(/no rewrite rule matches .*itx\.r2\.head/);
    } finally {
      await runtime.dispose();
    }
  },
);
