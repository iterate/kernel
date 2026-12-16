import { type Env, issuerOf } from "./env.ts";
import { gadgetOrigin } from "./gadget/catalog.ts";
import { oldIosClient } from "./ios.ts";

// The installer no longer publishes these metadata documents. Only an existing
// grant can renew. The provider verifies its refresh token, lifetime and exact
// client ID. Never redirect an old identity to a different client or fetch it.
export function retiredClient(env: Env, form: FormData | null, request: Request) {
  if (
    form?.get("grant_type") !== "refresh_token" ||
    form.getAll("grant_type").length !== 1 ||
    form.getAll("client_id").length !== 1 ||
    form.getAll("refresh_token").length !== 1 ||
    !form.get("refresh_token") ||
    request.headers.has("authorization")
  ) return;
  const clientId = form.get("client_id");
  if (clientId === oldIosClient.clientId) return oldIosClient;
  if (typeof clientId !== "string" || !URL.canParse(clientId)) return;
  const { origin, pathname } = new URL(clientId);
  if (clientId !== origin + pathname ||
      (origin !== gadgetOrigin(env) && origin !== "https://gadgets.iterate.com")) return;
  const zone = issuerOf(env).replace(/^https:\/\/iterate\./, "");
  if (pathname !== `/device-code/clients/${zone}.json` &&
      !/^\/devices\/[a-z0-9][a-z0-9-]{0,79}\/clients\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/.test(pathname)) return;
  return {
    clientId,
    clientName: "Gadget",
    redirectUris: [],
    tokenEndpointAuthMethod: "none",
    grantTypes: ["refresh_token"],
    responseTypes: [],
  };
}
