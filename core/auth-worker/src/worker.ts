import type { Env } from "./env.ts";

export { Auth, Deliveries, Enrolments, Melds } from "./rpc.ts";

export default {
  fetch: () => new Response("Not found", { status: 404 }),
} satisfies ExportedHandler<Env>;
