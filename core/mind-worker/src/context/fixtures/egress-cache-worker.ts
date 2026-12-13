import { env, WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  encodeFetchExpression,
  ITX_EXPRESSION_FETCH_HEADER,
  type IterateContextDurableObject,
} from "core-itx";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  DOOR: Fetcher;
};

// The Door as the boundary is to egress: a fetch() hop, then the request passed on by JS RPC.
defineItxHost({
  firstPartyFacets: {},
  egress: (request) => (env as unknown as Env).DOOR.fetch(request),
});

const URL_OUT = "https://upstream.example/manifest.json";

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const root = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/").name);
    const answered = async (sent: Promise<Response>) => {
      try {
        const answer = await sent;
        return { status: answer.status, cf: await answer.json() };
      } catch (error) {
        return { error: String(error) };
      }
    };
    if (new URL(request.url).pathname === "/hopped") {
      // A request that reached the context by a fetch() hop, as a sandbox's itx.fetch does.
      const headers = { [ITX_EXPRESSION_FETCH_HEADER]: encodeFetchExpression(["itx"]) };
      return Response.json(
        await answered(root.fetch(new Request(URL_OUT, { cache: "no-store", headers }))),
      );
    }
    // A request handed to itx.fetch by JS RPC, which keeps its cache mode.
    return Response.json(
      await answered(
        root.invoke(["itx", "fetch"], [new Request(URL_OUT, { cache: "no-store" })], {
          principal: null,
          platform: true,
        }) as Promise<Response>,
      ),
    );
  }
}
