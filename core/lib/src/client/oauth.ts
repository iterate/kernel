import * as oauth from "oauth4webapi";
import { z } from "zod";
import { mindApiUrlOf } from "../mind-api.ts";

const OAuthScope = z.enum(["iterate", "identity", "account", "organizations:write", "admin"]);
const OAuthScopes = z
  .array(OAuthScope)
  .transform((scopes) =>
    scopes.includes("identity") && !scopes.includes("iterate")
      ? [...new Set(scopes)]
      : [...new Set(["iterate", ...scopes])].filter((scope) => scope !== "identity"),
  )
  .refine((scopes) => !scopes.includes("identity") || scopes.length === 1, {
    message: "`identity` is asked for alone, or beside `iterate`.",
  });

export function authorizationServer(issuer: string): oauth.AuthorizationServer {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth2/auth`,
    token_endpoint: `${issuer}/oauth2/token`,
    registration_endpoint: `${issuer}/oauth2/register`,
    authorization_response_iss_parameter_supported: true,
  };
}

export async function authorizationCodeRequest(input: {
  issuer: string;
  authorizationEndpoint?: string;
  clientId: string;
  redirectUri: string;
  resources: string[];
  scopes?: string[];
}) {
  const verifier = oauth.generateRandomCodeVerifier();
  const challenge = await oauth.calculatePKCECodeChallenge(verifier);
  const state = oauth.generateRandomState();
  const url = new URL(input.authorizationEndpoint || new URL("/oauth2/auth", input.issuer).href);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: OAuthScopes.parse(input.scopes || []).join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  for (const resource of input.resources) url.searchParams.append("resource", resource);
  return { url, state, verifier };
}

export type DiscoveredMind = {
  address: string;
  resource: string;
  issuer: string;
  endpoints: {
    authorization: string;
    token: string;
    revocation?: string;
    registration?: string;
    deviceAuthorization?: string;
  };
  issParameter: boolean;
};

export function authorizationServerOf(mind: DiscoveredMind): oauth.AuthorizationServer {
  return {
    issuer: mind.issuer,
    authorization_endpoint: mind.endpoints.authorization,
    token_endpoint: mind.endpoints.token,
    revocation_endpoint: mind.endpoints.revocation,
    registration_endpoint: mind.endpoints.registration,
    device_authorization_endpoint: mind.endpoints.deviceAuthorization,
    authorization_response_iss_parameter_supported: mind.issParameter,
  };
}

export async function discoverMind(
  address: string,
  options: { local?: boolean } = {},
): Promise<DiscoveredMind | { error: string }> {
  const resource = mindApiUrlOf(address);
  const allowed = (value: unknown): value is string => {
    if (typeof value !== "string" || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    const loopback =
      ["localhost", "127.0.0.1"].includes(url.hostname) || url.hostname.endsWith(".localhost");
    return Boolean(options.local) && url.protocol === "http:" && loopback;
  };
  const http = (): oauth.HttpRequestOptions<"GET"> => ({
    signal: AbortSignal.timeout(10_000),
    [oauth.allowInsecureRequests]: Boolean(options.local),
  });

  let metadata: oauth.ResourceServer;
  try {
    const response = await oauth.resourceDiscoveryRequest(new URL(resource), http());
    metadata = await oauth.processResourceDiscoveryResponse(new URL(resource), response);
  } catch (error) {
    if (error instanceof oauth.OperationProcessingError)
      return { error: `${address} does not answer as an iterate mind. Check the address.` };
    return { error: `${new URL(resource).host} could not be reached. Check the address.` };
  }
  if (metadata.resource !== resource)
    return { error: `${address} does not answer as an iterate mind. Check the address.` };
  const issuer = metadata.authorization_servers?.[0];
  if (!issuer) return { error: `${address} does not name a sign-in provider.` };
  if (!allowed(issuer))
    return { error: `${address} names a sign-in provider that does not use https.` };

  const issuerHost = new URL(issuer).host;
  let as: oauth.AuthorizationServer;
  try {
    const response = await oauth.discoveryRequest(new URL(issuer), {
      ...http(),
      algorithm: "oauth2",
    });
    as = await oauth.processDiscoveryResponse(new URL(issuer), response);
  } catch (error) {
    if (error instanceof oauth.OperationProcessingError)
      return {
        error: `${issuerHost}, the sign-in provider of ${address}, does not answer as one.`,
      };
    return { error: `${issuerHost}, the sign-in provider of ${address}, could not be reached.` };
  }
  if (as.issuer !== issuer)
    return { error: `${issuerHost}, the sign-in provider of ${address}, does not answer as one.` };
  const {
    authorization_endpoint,
    token_endpoint,
    revocation_endpoint,
    registration_endpoint,
    device_authorization_endpoint,
  } = as;
  if (!allowed(authorization_endpoint) || !allowed(token_endpoint))
    return {
      error: `${issuerHost}, the sign-in provider of ${address}, does not publish its sign-in endpoints.`,
    };
  return {
    address,
    resource,
    issuer,
    endpoints: {
      authorization: authorization_endpoint,
      token: token_endpoint,
      revocation: allowed(revocation_endpoint) ? revocation_endpoint : undefined,
      registration: allowed(registration_endpoint) ? registration_endpoint : undefined,
      deviceAuthorization: allowed(device_authorization_endpoint)
        ? device_authorization_endpoint
        : undefined,
    },
    issParameter: as.authorization_response_iss_parameter_supported === true,
  };
}
