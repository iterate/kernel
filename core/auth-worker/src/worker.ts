import type { Env } from "./env.ts";

export { Auth } from "./rpc.ts";

export default {
  fetch: () => new Response("Not found", { status: 404 }),
} satisfies ExportedHandler<Env>;
