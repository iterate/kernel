import type { WorkerEntrypoint } from "cloudflare:workers";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { sha256Hex } from "iterate/acts";
import { failureKind, isPlatformFailureKind } from "iterate/platform-retry";
import { isRecord } from "./secrets.ts";

type Read = (url: string) => Promise<{ status: number; body: unknown }>;
type Profile = WorkerEntrypoint & { run(input: object, read: Read): Promise<unknown> };

async function profileBody(response: Response) {
  const decoder = new TextDecoder();
  let body = "", remaining = 1 << 20;
  for await (const bytes of response.body!) {
    if ((remaining -= bytes.length) < 0) throw Error();
    body += decoder.decode(bytes, { stream: true });
  }
  return JSON.parse(body + decoder.decode()) as unknown;
}

// The registrar approves the identity function together with the endpoints. Never load code
// supplied in an exchange request. Credentials stay inside this invocation of the vault.
export async function oauthProfile(
  loader: WorkerLoader, client: { profile: string; urls: string[] }, tokens: Record<string, unknown>,
  secrets: (string | undefined)[], input: { initial: boolean; requested: string; scope?: string }, send: (req: Request) => Promise<Response>,
) {
  const source = `import { WorkerEntrypoint } from "cloudflare:workers";
    export class Profile extends WorkerEntrypoint {
      run(input, read) { return (${client.profile})(input, read) }
    }`;
  const worker = loader.get("oauth:" + await sha256Hex(source), () => ({
    compatibilityDate: COMPATIBILITY_DATE, mainModule: "profile.js", modules: { "profile.js": source },
    globalOutbound: null, limits: { cpuMs: 500, subRequests: 128 },
  }));
  // Compare JSON with JSON, including escaped characters in opaque credentials.
  const credentials = [...secrets, tokens.access_token, tokens.refresh_token, tokens.id_token]
    .filter((s): s is string => typeof s === "string" && !!s).map(s => JSON.stringify(s).slice(1, -1));
  const checked = <T>(data: T) => {
    const text = JSON.stringify(data);
    if (credentials.some(token => text.includes(token))) throw Error();
    return data;
  };
  const ids: Record<string, string> = {};
  for (const [key, value] of Object.entries(tokens))
    if (key !== "__proto__" && isRecord(value) && typeof value.id === "string" && /^[\w-]{1,128}$/.test(value.id)) ids[key] = value.id;
  let transient = false, active = input.initial, remaining = 104;
  const read = async (url: string) => {
    const u = new URL(url);
    if (!active || --remaining < 0 || u.username || u.password || !client.urls.includes(u.origin)) throw Error("Denied");
    try {
      const response = await send(new Request(u, {
        headers: { authorization: "Bearer " + tokens.access_token, accept: "application/json", "user-agent": "iterate-vault" },
        redirect: "manual", signal: AbortSignal.timeout(10_000),
      }));
      const status = response.status;
      if (status === 408 || status === 429 || status >= 500) throw Error();
      if (status >= 300 && status < 400) throw Error();
      if (!response.ok) return { status, body: null };
      return { status, body: checked(await profileBody(response)) };
    } catch {
      transient = true;
      throw Error("Profile unavailable");
    }
  };
  try {
    const profile = worker.getEntrypoint<Profile>("Profile");
    const result = await profile.run(checked({ ...input, ids }), read);
    return transient ? undefined : result;
  } catch (error) {
    return transient || isPlatformFailureKind(failureKind(error)) ? undefined : null;
  } finally { active = false; }
}
