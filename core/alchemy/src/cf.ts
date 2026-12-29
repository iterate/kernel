// Use the same profile as cf. Keep the token inside the process, including in a sandbox
// where the environment holds a vault placeholder instead of an OAuth token.
export async function cloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const { createCfAuth } = await import("@cloudflare/workers-auth/cf");
  const login = async (): Promise<never> => { throw Error("Run cf auth login first"); };
  const auth = createCfAuth({
    logger: console, userAgent: "iterate", prompt: login, select: login,
    isNoDefaultValueProvidedError: () => false,
  });
  return (await auth.getOAuthTokenFromLocalState()) || login();
}
