// The K0 spike's Worker (src/context/fixtures/share-asker.ts) on Cloudflare, where a loaded
// isolate's timer and a second session of the same loader id are the edge's and not workerd's:
//
//   node scripts/share-asker-deployed.ts deploy    uploads it to the account's workers.dev
//   node scripts/share-asker-deployed.ts prove     runs src/context/share-asker-cases.ts against it
//   node scripts/share-asker-deployed.ts destroy   deletes it
//
// `deploy` and `destroy` need CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. Every command needs
// SHARE_ASKER_KEY: the Worker answers no request without it, since its address is public.
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { shareAskerCases } from "../src/context/share-asker-cases.ts";
import { shareAskerModules } from "../src/context/share-asker-modules.ts";

const NAME = "share-asker-k0";
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

async function cloudflare(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${need("CLOUDFLARE_ACCOUNT_ID")}${path}`,
    {
      ...init,
      headers: { ...init?.headers, authorization: `Bearer ${need("CLOUDFLARE_API_TOKEN")}` },
    },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`${init?.method || "GET"} ${path}: ${response.status} ${text}`);
  return (JSON.parse(text) as { result: unknown }).result;
}

const json = (body: unknown) => ({
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

async function address(): Promise<string> {
  const { subdomain } = (await cloudflare("/workers/subdomain")) as { subdomain: string };
  return `wss://${NAME}.${subdomain}.workers.dev`;
}

async function deploy() {
  const { worker, sdk, thing } = await shareAskerModules();
  const text = (name: string, value: string) => ({ type: "plain_text", name, text: value });
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({
      main_module: "main.js",
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
      bindings: [
        {
          type: "durable_object_namespace",
          name: "CONTEXTS",
          class_name: "IterateContextDurableObject",
        },
        { type: "version_metadata", name: "CF_VERSION_METADATA" },
        { type: "worker_loader", name: "LOADER" },
        text("COMPATIBILITY_DATE", COMPATIBILITY_DATE),
        text("KEY", need("SHARE_ASKER_KEY")),
      ],
      migrations: { new_tag: "v1", new_sqlite_classes: ["IterateContextDurableObject"] },
    }),
  );
  const module = (name: string, contents: string, type = "application/javascript+module") =>
    form.set(name, new File([contents], name, { type }));
  module(
    "main.js",
    'import SDK from "./sdk.txt";\nimport THING from "./thing.txt";\nglobalThis.SHARE_ASKER_TEXTS = { SDK, THING };\nexport * from "./worker.js";\nexport { default } from "./worker.js";\n',
  );
  module("worker.js", worker);
  module("sdk.txt", sdk, "text/plain");
  module("thing.txt", thing, "text/plain");
  await cloudflare(`/workers/scripts/${NAME}`, { method: "PUT", body: form });
  await cloudflare(`/workers/scripts/${NAME}/subdomain`, {
    method: "POST",
    ...json({ enabled: true, previews_enabled: false }),
  });
  return { deployed: await address() };
}

async function prove() {
  const origin = process.env.SHARE_ASKER_ORIGIN || (await address());
  const { thing } = await shareAskerModules();
  const laterMs = Number(process.env.SHARE_ASKER_LATER_MS || 60_000);
  return {
    origin,
    ...(await shareAskerCases(origin, { laterMs, thing, key: need("SHARE_ASKER_KEY") })),
  };
}

async function destroy() {
  await cloudflare(`/workers/scripts/${NAME}?force=true`, { method: "DELETE" });
  return { destroyed: NAME };
}

const command = { deploy, prove, destroy }[process.argv[2] || ""];
if (!command) throw new Error("say deploy, prove or destroy");
console.info(JSON.stringify(await command(), null, 1));
// the sessions' sockets stay open
process.exit(0);
