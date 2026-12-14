import * as v from "valibot";
import { OwnerEmailPattern } from "./mind-config.ts";
import { SignInMethod } from "./principal.ts";

export const APP_DESCRIPTION_PATH = "/.well-known/iterate-app";

export const AppDescription = v.object({
  name: v.pipe(v.string(), v.minLength(1)),
  icon: v.optional(v.pipe(v.string(), v.startsWith("/"))),
  for: v.optional(v.literal("members")),
  signIn: v.optional(v.tupleWithRest([SignInMethod], SignInMethod)),
  allowedEmails: v.optional(v.pipe(v.array(v.pipe(v.string(), v.email(), v.toLowerCase())), v.minLength(1))),
  allowedEmailPatterns: v.optional(v.pipe(v.array(OwnerEmailPattern), v.minLength(1))),
});
export type AppDescription = v.InferOutput<typeof AppDescription>;

export function serveAppDescription(request: Request, app: AppDescription): Response | null {
  if (new URL(request.url).pathname !== APP_DESCRIPTION_PATH) return null;
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  if ("emailDomains" in app)
    throw new Error(
      'emailDomains is not read: name the people in allowedEmailPatterns, as "*@example.com"',
    );
  return Response.json(v.parse(AppDescription, app), { headers: { "cache-control": "no-store" } });
}
