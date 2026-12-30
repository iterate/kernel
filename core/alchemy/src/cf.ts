import { Console } from "node:console";
import * as v from "valibot";

// Route cf auth logs to stderr so callers like prepare.ts keep stdout clean for the stage name.
export const cfAuthLogger = new Console(process.stderr, process.stderr);

// Use the same profile as cf. Keep the token inside the process, including in a sandbox
// where the environment holds a vault placeholder instead of an OAuth token.
export async function cloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const { createCfAuth } = await import("@cloudflare/workers-auth/cf");
  const login = async (): Promise<never> => { throw Error("Run cf auth login first"); };
  const auth = createCfAuth({
    logger: cfAuthLogger, userAgent: "iterate", prompt: login, select: login,
    isNoDefaultValueProvidedError: () => false,
  });
  return (await auth.getOAuthTokenFromLocalState()) || login();
}

/** JSON text as `schema`, or undefined for text that is none. */
export function parsed<T>(schema: v.GenericSchema<unknown, T>, text: string): T | undefined {
  try {
    return v.parse(schema, JSON.parse(text));
  } catch {
    return undefined;
  }
}

const finiteNumber = v.pipe(v.number(), v.finite());

const Envelope = v.object({
  result: v.optional(v.unknown()),
  result_info: v.nullish(v.object({ total_count: v.optional(finiteNumber) })),
  errors: v.nullish(
    v.array(v.object({ code: v.optional(finiteNumber), message: v.optional(v.string()) })),
  ),
});

export type Answer = { status: number; result: unknown; total: number; error: string };
export type Cloudflare = (method: string, path: string, body?: unknown) => Promise<Answer>;

/** `answer.result` as `schema`, or undefined when Cloudflare sent something else. */
export const resultOf = <T>(schema: v.GenericSchema<unknown, T>, answer: Answer): T | undefined =>
  v.parse(v.fallback(v.optional(schema), undefined), answer.result);

/** One request to Cloudflare's API with `token`: status, `result`, total count, and errors. */
export const cloudflare =
  (token: string): Cloudflare =>
  async (method, path, body) => {
    const answer = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": "iterate",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
    });
    const text = await answer.text();
    const said = parsed(Envelope, text);
    const errors = (said?.errors || [])
      .map((error) => `${error.message || ""}${error.code ? ` (code ${error.code})` : ""}`)
      .join("; ");
    return {
      status: answer.status,
      result: said?.result,
      total: said?.result_info?.total_count ?? 0,
      error: errors || text.slice(0, 200),
    };
  };
