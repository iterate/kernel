import { z } from "zod";
import { OwnerEmailPattern } from "./mind-config.ts";
import { SignInMethod } from "./principal.ts";

export const APP_DESCRIPTION_PATH = "/.well-known/iterate-app";

export const AppDescription = z.object({
  name: z.string().min(1),
  icon: z.string().startsWith("/").optional(),
  for: z.literal("members").optional(),
  signIn: z.tuple([SignInMethod], SignInMethod).optional(),
  allowedEmails: z.array(z.email().toLowerCase()).min(1).optional(),
  allowedEmailPatterns: z.array(OwnerEmailPattern).min(1).optional(),
});
export type AppDescription = z.infer<typeof AppDescription>;

export function serveAppDescription(request: Request, app: AppDescription): Response | null {
  if (new URL(request.url).pathname !== APP_DESCRIPTION_PATH) return null;
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  if ("emailDomains" in app)
    throw new Error(
      'emailDomains is not read: name the people in allowedEmailPatterns, as "*@example.com"',
    );
  return Response.json(AppDescription.parse(app), { headers: { "cache-control": "no-store" } });
}
