import { noStoreJson, seeOther } from "./util.ts";

export const IOS_CLIENT_PATH = "/ios/client.json";
export const IOS_RETURN_PATH = "/ios/return";

export const IOS_ASSOCIATION_PATH = "/.well-known/apple-app-site-association";

// Match only public view links on the app’s associated domains. Keep account
// pages, the browser-only public line and OAuth on their existing paths.
export function iosAssociationResponse(hostname: string, head: boolean) {
  if (!["iterate.iterate.com", "iterate.garple.com", "iterate.templestein.family"].includes(hostname))
    return new Response(null, { status: 404 });
  const details = [{
    appIDs: ["383MMMT8UG.com.iterate.app"],
    components: [
      { "/": "/", "#": "*&bare=*", exclude: true },
      { "/": "/", "#": "name=/*" },
    ],
  }];
  return new Response(head ? null : JSON.stringify({ applinks: { details } }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
  });
}

// The issuer hosts both the public app description and the HTTPS handoff to iOS.
export function iosClientResponse(issuer: string) {
  return noStoreJson({
    client_id: issuer + IOS_CLIENT_PATH,
    client_name: "iterate for iPhone",
    redirect_uris: [issuer + IOS_RETURN_PATH],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

export function iosReturnResponse(url: URL) {
  const params = url.searchParams;
  const state = params.get("state");
  const result = params.has("error") ? "error" : "code";
  if (
    !state ||
    !params.get(result) ||
    (params.has("error") && params.has("code")) ||
    params.get("iss") !== url.origin ||
    ["iss", "state", result].some((name) => params.getAll(name).length !== 1)
  )
    return new Response("Invalid sign-in return.", {
      status: 400,
      headers: { "cache-control": "no-store" },
    });

  // Rebuild the query. No caller-supplied destination, extra parameters or cookies.
  const answer = new URLSearchParams({ state, iss: url.origin, [result]: params.get(result)! });
  return seeOther(
    `com.iterate.app://oauth?${answer}`,
    new Headers({ "referrer-policy": "no-referrer" }),
  );
}

// Builds through 43 used this URL as the public client ID. A refresh token is
// bound to it. Resolve that one retired registration locally for renewals only.
export const oldIosClient = {
  clientId: "https://app.iterate.com/ios/client.json",
  clientName: "iterate for iPhone",
  redirectUris: ["https://app.iterate.com/ios/return"],
  tokenEndpointAuthMethod: "none",
  grantTypes: ["authorization_code", "refresh_token"],
  responseTypes: ["code"],
};
