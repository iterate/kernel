export { sha256Hex } from "iterate/acts";
import { createPrivateKey } from "node:crypto";
import { createAppAuth } from "@octokit/auth-app";
import {
  SECRET_OPERATIONS,
  type ClientAuth,
  type SecretEqualsVerification,
  type SecretHmacSigning,
  type SecretHmacVerification,
  type SecretBodyField,
  type SecretMaterial,
  type SecretOperation,
  type SecretProxy,
  type SecretRefresh,
} from "iterate/api";
import { codedError } from "iterate/lib";
import { retryAfterMs } from "iterate/platform-retry";
import { isMindControlPlaneHostname, isMindId } from "iterate/signed";
import {
  basicCredentialOf,
  placeholderOf,
  SECRET_PATH,
  SECRET_PLACEHOLDER,
} from "iterate/secret-placeholder";
import * as v from "valibot";
import { SecretRefreshKind } from "./secret/contract.ts";

export type SecretRecord = {
  material: SecretMaterial;
  urls: string[];
  refresh: SecretRefresh | null;
} & SecretUse;

export type ProxiedSecretRecord = { proxy: SecretProxy; urls: string[]; refresh: null } & SecretUse;

export function proxiedSecretRecordOf(input: Record<string, unknown>): ProxiedSecretRecord {
  const parsed = v.safeParse(
    ProxiedSetInput,
    Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
  );
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      'secrets.set with proxy: pass { material: null, urls, proxy, placement?: "header" } and nothing else, with one origin in urls at least: the secret proxy holds the value, keeps it fresh and uses it',
    );
  return {
    proxy: secretProxyOf(parsed.output.proxy),
    urls: originsOf(parsed.output.urls),
    refresh: null,
    placement: "header",
    operations: [],
    lendTo: [],
  };
}

const ProxiedSetInput = v.strictObject({
  material: v.null(),
  urls: v.pipe(v.array(v.string()), v.minLength(1)),
  proxy: v.unknown(),
  placement: v.optional(v.literal("header")),
});

export function secretProxyOf(value: unknown): SecretProxy {
  const refuse = (sentence: string) => codedError("INVALID_INPUT", `secrets: a secret by proxy: ${sentence}`);
  const parsed = v.safeParse(v.strictObject({ mind: v.string(), url: v.string() }), value);
  if (!parsed.success) throw refuse("proxy is { mind, url }, two strings and nothing else");
  const { mind, url } = parsed.output;
  if (!isMindId(mind) && !isMindControlPlaneHostname(mind))
    throw refuse("proxy.mind is the id of a mind, or its control-plane hostname, lowercase");
  const parsedUrl = URL.parse(url);
  const asWritten = parsedUrl?.href === url || (parsedUrl?.pathname === "/" && parsedUrl.href === `${url}/`);
  if (
    parsedUrl?.protocol !== "https:" ||
    !asWritten ||
    parsedUrl.username ||
    parsedUrl.password ||
    url.includes("?") ||
    url.includes("#") ||
    url.endsWith("/")
  )
    throw refuse(
      "proxy.url is an https URL, with a path or none, and no query, fragment, trailing slash or credentials",
    );
  return { mind, url };
}

// `lendTo: null` allows every secret of the mind; `[]` allows none.
export type SecretUse = {
  placement: "header" | "url";
  operations: SecretOperation[];
  lendTo: string[] | null;
  statementPaths?: string[];
  bodyFields?: SecretBodyField[];
};

export function secretUseOf(
  options:
    | {
        placement?: unknown;
        operations?: unknown;
        lendTo?: unknown;
        statementPaths?: unknown;
        bodyFields?: unknown;
      }
    | undefined,
  urls: readonly string[],
): SecretUse {
  const given = options?.statementPaths;
  if (
    given !== undefined &&
    (!Array.isArray(given) ||
      !given.every((path) => typeof path === "string" && path.startsWith("/")))
  )
    throw new Error("secrets: statementPaths lists paths, each starting with /");
  const statementPaths = given && { statementPaths: [...new Set<string>(given)] };
  const bodyFields = bodyFieldsOf(options?.bodyFields, urls);
  const placement = options?.placement ?? "header";
  if (placement !== "header" && placement !== "url")
    throw new Error('secrets: placement is "header" or "url"');
  const operations = options?.operations ?? [];
  const known = (operation: unknown): operation is SecretOperation =>
    SECRET_OPERATIONS.some((name) => name === operation);
  if (!Array.isArray(operations) || !operations.every(known))
    throw new Error(`secrets: operations names some of ${SECRET_OPERATIONS.join(", ")}`);
  // Absent is no path, the default. Null is every path, said outright: it is what `describe()`
  // answers for a secret that lends to every path, so a secret set again from its description is
  // not narrowed, and it is the one way to lend to secrets whose paths are not known yet. Any
  // other value that is no list of paths ("", 0, false) is refused below.
  const givenLendTo = options?.lendTo;
  if (operations.includes("oauthClient") &&
      (operations.length !== 1 || bodyFields?.length || givenLendTo === null ||
       (Array.isArray(givenLendTo) && givenLendTo.length) || placement !== "header"))
    throw new Error("An OAuth client is used exclusively by the vault");
  if (givenLendTo === null)
    return {
      placement,
      operations: [...new Set(operations)],
      lendTo: null,
      bodyFields,
      ...statementPaths,
    };
  // oxlint-disable-next-line iterate/simple-truthiness-check -- as above: only an absent lendTo is the default
  const lendTo = givenLendTo === undefined ? [] : givenLendTo;
  if (!Array.isArray(lendTo) || !lendTo.every((path) => SECRET_PATH.test(String(path))))
    throw new Error(
      "secrets: lendTo lists secret paths, /secrets/<name>, or is null for every secret of the mind",
    );
  return {
    placement,
    operations: [...new Set(operations)],
    lendTo: [...new Set<string>(lendTo)],
    bodyFields,
    ...statementPaths,
  };
}

function bodyFieldsOf(given: unknown, urls: readonly string[]): SecretBodyField[] | undefined {
  if (given === undefined) return undefined;
  const parsed = v.safeParse(BodyFields, given);
  if (!parsed.success)
    throw new Error(
      `secrets: bodyFields lists at most 10 of { method, url, field }: ${parsed.issues[0]?.message}`,
    );
  const fields = new Map<string, SecretBodyField>();
  for (const { method, url, field, form } of parsed.output) {
    const written = URL.parse(url);
    if (written?.href !== url)
      throw new Error(`secrets: bodyFields: ${JSON.stringify(url)} is not as a URL writes itself`);
    if (!urls.includes(written.origin))
      throw new Error(
        `secrets: bodyFields: ${url} is outside the pin ${urls.join(", ")}: a secret goes into a body only at a pinned host`,
      );
    if (form && method.toUpperCase() === "GET")
      throw new Error(
        `secrets: bodyFields: the fields of a GET are those of the JSON frames a WebSocket sends, never a form's`,
      );
    if (form && field.includes("."))
      throw new Error(
        `secrets: bodyFields: ${field} is no field of a form: a form's field is one name, with no dot`,
      );
    fields.set(JSON.stringify([method.toUpperCase(), url, field]), {
      method: method.toUpperCase(),
      url,
      field,
      ...(form ? { form } : {}),
    });
  }
  for (const { method, url, form } of fields.values())
    if (
      [...fields.values()].some(
        (other) => other.method === method && other.url === url && other.form !== form,
      )
    )
      throw new Error(
        `secrets: bodyFields: the fields of a ${method} to ${url} are all of a form, or all of JSON`,
      );
  return fields.size ? [...fields.values()] : undefined;
}

const BodyFields = v.pipe(
  v.array(
    v.strictObject({
      method: v.pipe(v.string(), v.regex(/^[A-Za-z]{1,20}$/, "method is one word, such as POST")),
      url: v.pipe(
        v.string(),
        v.maxLength(2000, "url has at most 2,000 characters"),
        v.regex(
          /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~-]+)+\/?$/,
          "url is an https URL with a path of plain parts and no query, such as https://api.example.com/v1/sinks",
        ),
      ),
      field: v.pipe(
        v.string(),
        v.maxLength(200, "field has at most 200 characters"),
        v.regex(
          /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/,
          "field is the dotted name of a field of the body's JSON object, such as config.token",
        ),
      ),
      form: v.optional(v.literal(true, "form is true, or absent for a JSON body")),
    }),
  ),
  v.maxLength(10),
);

const EXCHANGE_SOURCE_MAX_CHARS = 64 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

const CLIENT_AUTHS: readonly ClientAuth[] = ["client_secret_basic", "client_secret_post", "none", "vault"];

export function clientAuthOf(value: unknown): ClientAuth {
  if (value === undefined) return "client_secret_basic";
  const known = CLIENT_AUTHS.find((method) => method === value);
  if (!known)
    throw new Error(
      `secrets: clientAuth is one of ${CLIENT_AUTHS.join(", ")} (RFC 8414 token_endpoint_auth_methods_supported), got ${JSON.stringify(value)}`,
    );
  return known;
}

export function normalizeTokenEndpoint(value: unknown, what: string): string {
  if (typeof value !== "string")
    throw codedError("INVALID_INPUT", `${what} must be an https URL`);
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:")
    throw codedError("INVALID_INPUT", `${what} must be an https URL`);
  if (url.username || url.password)
    throw codedError("INVALID_INPUT", `${what} carries no user or password`);
  if (url.hash) throw codedError("INVALID_INPUT", `${what} carries no fragment`);
  return url.href;
}

export function assertPinnedTokenEndpoint(url: string, pinned: string): void {
  const expected = URL.parse(pinned);
  const actual = URL.parse(url);
  if (
    !expected ||
    expected.protocol !== "https:" ||
    expected.username ||
    expected.password ||
    expected.hash ||
    !actual ||
    actual.protocol !== "https:" ||
    actual.username ||
    actual.password ||
    actual.hash ||
    actual.href !== expected.href
  )
    throw new Error(
      `the token endpoint ${actual?.origin ?? url} does not match the pinned token endpoint`,
    );
}

export function originsOf(urls: unknown): string[] {
  if (!Array.isArray(urls)) throw new Error("secrets: urls is a list of URLs");
  return [...new Set(urls.map((url) => new URL(String(url)).origin))];
}

const REFRESH_STATUSES_MAX = 8;

export function refreshStatusesOf(statuses: unknown): { statuses?: number[] } {
  if (statuses === undefined) return {};
  if (
    !Array.isArray(statuses) ||
    statuses.length > REFRESH_STATUSES_MAX ||
    !statuses.every((status) => Number.isInteger(status) && status >= 400 && status <= 599)
  )
    throw new Error(
      `secrets: refresh.statuses is a list of at most ${REFRESH_STATUSES_MAX} statuses from 400 to 599, got ${JSON.stringify(statuses)}`,
    );
  const named = [...new Set<number>(statuses)].filter((status) => status !== 401);
  return named.length ? { statuses: named.sort((a, b) => a - b) } : {};
}

export function normalizeSecretRecord(
  material: unknown,
  options:
    | {
        urls?: unknown;
        refresh?: unknown;
        placement?: unknown;
        operations?: unknown;
        lendTo?: unknown;
        statementPaths?: unknown;
        bodyFields?: unknown;
      }
    | undefined,
): SecretRecord {
  if (typeof material !== "string" && !isRecord(material))
    throw new Error("secrets: material is a string or a JSON object");
  const urls = options?.urls === undefined ? [] : originsOf(options.urls);
  if (urls.length === 0)
    throw new Error(
      "secrets: urls is required — the origins this secret may be sent to; a secret is never sent anywhere else",
    );
  const use = secretUseOf(options, urls);
  let refresh: SecretRefresh | null = null;
  if (options?.refresh) {
    const parsedKind = isRecord(options.refresh)
      ? v.safeParse(SecretRefreshKind, options.refresh.kind)
      : undefined;
    if (!isRecord(options.refresh) || !parsedKind?.success)
      throw new Error(
        `secrets: refresh.kind is one of ${SecretRefreshKind.options.join(", ")}, got ${JSON.stringify(isRecord(options.refresh) ? options.refresh.kind : options.refresh)}`,
      );
    const kind = parsedKind.output;
    const strategy = options.refresh;
    const statuses = refreshStatusesOf(strategy.statuses);
    if (kind === "worker") {
      const { source } = strategy;
      if (typeof source !== "string" || !/\bexchange\b/.test(source))
        throw new Error(
          "secrets: refresh.source is an ES module exporting `async function exchange(material, fetch)`",
        );
      if (source.length > EXCHANGE_SOURCE_MAX_CHARS)
        throw new Error(
          `secrets: refresh.source is ${source.length} chars, over the ${EXCHANGE_SOURCE_MAX_CHARS}-char ceiling`,
        );
      return { material, urls, refresh: { kind, source, ...statuses }, ...use };
    }
    if (strategy.client !== undefined) throw new Error("secrets: refresh.client is unsupported");
    if (kind === "oauth-refresh-token") {
      const tokenEndpoint = normalizeTokenEndpoint(
        strategy.tokenEndpoint,
        "secrets: refresh.tokenEndpoint",
      );
      if (isRecord(material) && typeof material.clientSecret === "string")
        clientSecretReferenceOf(material.clientSecret);
      let resource: string | undefined;
      if (strategy.resource !== undefined) {
        if (typeof strategy.resource !== "string" || !strategy.resource)
          throw new Error("secrets: refresh.resource must be a non-empty string");
        resource = strategy.resource;
      }
      refresh = {
        kind,
        tokenEndpoint,
        clientAuth: clientAuthOf(strategy.clientAuth),
        ...(resource && { resource }),
        ...statuses,
      };
    } else {
      const apiOrigin = new URL(
        normalizeTokenEndpoint(strategy.apiOrigin, "secrets: refresh.apiOrigin"),
      ).origin;
      if (!urls.includes(apiOrigin))
        throw new Error(
          `secrets: refresh.apiOrigin ${apiOrigin} is outside the pin ${urls.join(", ")} — a refresh only ever sends the material toward a pinned host`,
        );
      const installationId = String(strategy.installationId ?? "");
      if (!/^[a-zA-Z0-9_-]+$/.test(installationId))
        throw new Error("secrets: refresh.installationId is GitHub's id ([a-zA-Z0-9_-]+)");
      refresh = {
        kind,
        apiOrigin,
        installationId,
        ...statuses,
      };
    }
  }
  return { material, urls, refresh, ...use };
}

const PUBLIC_FIELDS_MAX = 10;
const PUBLIC_FIELD_MAX_CHARS = 1024;

export function publicFieldsOf(material: unknown, names: unknown): Record<string, string> {
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
    throw new Error("secrets: public is a list of the material's field names");
  if (names.length > PUBLIC_FIELDS_MAX)
    throw new Error(`secrets: public names at most ${PUBLIC_FIELDS_MAX} fields`);
  if (!isRecord(material))
    throw new Error("secrets: public names fields of an object material — a string has none");
  return Object.fromEntries(
    names.map((name) => {
      const value = material[name];
      if (typeof value !== "string")
        throw new Error(
          `secrets: public field ${JSON.stringify(name)} is not a string field of the material`,
        );
      if (value.length > PUBLIC_FIELD_MAX_CHARS)
        throw new Error(
          `secrets: public field ${JSON.stringify(name)} is ${value.length} chars, over the ${PUBLIC_FIELD_MAX_CHARS}-char ceiling`,
        );
      return [name, value];
    }),
  );
}

function secretPlaceholderOf(value: string): { path: string; field?: string } | null {
  const [match] = [...value.matchAll(SECRET_PLACEHOLDER)];
  if (match?.index !== 0 || match[0].length !== value.length) return null;
  const [, path = "", field] = match;
  return field ? { path, field } : { path };
}

export function clientSecretReferenceOf(
  clientSecret: string,
): { path: string; field?: string } | null {
  const reference = secretPlaceholderOf(clientSecret);
  if (reference || !clientSecret.includes("getSecret(")) return reference;
  throw codedError(
    "INVALID_INPUT",
    'secrets: a clientSecret that names the secret holding it is one placeholder and nothing else, getSecret("/secrets/<name>") or getSecret("/secrets/<name>", { field: "a.b" })',
  );
}

export class SecretRefused extends Error {
  readonly mintable: boolean;
  // Erasable syntax: no parameter properties.
  constructor(message: string, mintable = false) {
    super(message);
    this.mintable = mintable;
  }
}

// Keys listed here are reserved for the secret's refresh and never substituted or lent.
export const REFRESH_READS = {
  "oauth-refresh-token": v.object({
    refreshToken: v.pipe(v.string(), v.minLength(1)),
    clientId: v.pipe(v.string(), v.minLength(1)),
    clientSecret: v.optional(v.string()),
  }),
  "github-app-installation": v.object({ appId: v.string(), privateKey: v.string() }),
  worker: v.object({}),
} satisfies Record<SecretRefresh["kind"], v.GenericSchema>;

export function refreshOnlyFieldRefusal(
  refresh: SecretRefresh | null,
  path: string,
  field: string | undefined,
): string | null {
  const name = field?.split(".")[0];
  if (!refresh || !name || !Object.hasOwn(REFRESH_READS[refresh.kind].entries, name)) return null;
  return `${JSON.stringify(name)} of ${path} is what the secret's ${refresh.kind} refresh reads to make a new access token: it is given to that refresh alone`;
}

function secretFieldOf(
  material: SecretMaterial,
  field: string,
  placeholder: string,
  where: string,
): string {
  if (typeof material === "string")
    throw new SecretRefused(
      `itx.fetch: ${placeholder} in ${where} names a field, but the secret is one string, not an object`,
    );
  let value: unknown = material;
  for (const segment of field.split(".")) value = isRecord(value) ? value[segment] : undefined;
  if (typeof value !== "string")
    throw new SecretRefused(
      `itx.fetch: ${placeholder} in ${where}: the secret has no string at field "${field}"; its fields are ${fieldNamesOf(material)}`,
      true,
    );
  return value;
}

// The names alone, never the values; a name that is no identifier may be data (a phone number), so it is only counted.
function fieldNamesOf(material: SecretMaterial): string {
  const fields = stringFieldsOf(material);
  const named = fields.filter((field) => /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(field));
  const others = fields.length - named.length;
  if (!others) return named.join(", ") || "none";
  return [...named, `${named.length ? "and " : ""}${others} other${others === 1 ? "" : "s"}`].join(", ");
}

const stringFieldsOf = (value: unknown, prefix = ""): string[] =>
  isRecord(value)
    ? Object.entries(value).flatMap(([key, inner]) =>
        typeof inner === "string"
          ? [`${prefix}${key}`]
          : stringFieldsOf(inner, `${prefix}${key}.`),
      )
    : [];

export type SecretResolver = (
  path: string,
  field: string | undefined,
) => Promise<SecretMaterial | null> | SecretMaterial | null;

export async function secretValueOf(
  match: RegExpMatchArray,
  where: string,
  url: string,
  resolve: SecretResolver,
): Promise<string> {
  const [, path = "", field, appJwt] = match;
  const placeholder = placeholderOf(path, field, appJwt);
  const stored = await resolve(path, field);
  // oxlint-disable-next-line iterate/simple-truthiness-check -- null means no secret is stored; a stored empty-string value is a real secret and must be substituted, not refused
  if (stored == null)
    throw new SecretRefused(
      `itx.fetch: no stored mind secret for ${placeholder} in ${where}`,
      true,
    );
  if (appJwt) return githubAppJwtOf(stored, placeholder, where, url);
  if (field) return secretFieldOf(stored, field, placeholder, where);
  if (typeof stored === "string") return stored;
  throw new SecretRefused(
    `itx.fetch: ${placeholder} in ${where} names no field, but the secret is a JSON object — pick one with { field: "…" }`,
  );
}

export async function substituteMindSecrets(
  request: Request,
  resolve: SecretResolver,
  substitutedValues?: Set<string>,
): Promise<Request> {
  const substitute = async (value: string, where: string, encode: boolean) => {
    if (!value.includes("getSecret(")) return null;
    let out = "";
    let last = 0;
    let any = false;
    for (const m of value.matchAll(SECRET_PLACEHOLDER)) {
      const secret = await secretValueOf(m, where, request.url, resolve);
      // `:` kept: a Telegram bot token sits in a URL path
      const spliced = encode ? encodeURIComponent(secret).replaceAll("%3A", ":") : secret;
      substitutedValues?.add(secret).add(spliced);
      out += value.slice(last, m.index) + spliced;
      last = m.index + m[0].length;
      any = true;
    }
    return any ? out + value.slice(last) : null;
  };

  const url = await substitute(request.url, "the request URL", true);
  const base = url ? new Request(url, request) : request;
  const headers = new Headers(base.headers);
  let changed = false;
  for (const [name, value] of base.headers) {
    const credential = basicCredentialOf(value);
    const inCredential = credential
      ? await substitute(credential, `header "${name}"`, false)
      : null;
    const credentialHeader = inCredential
      ? `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(inCredential)))}`
      : null;
    if (credentialHeader) substitutedValues?.add(credentialHeader.slice("Basic ".length));
    const substituted = credentialHeader || (await substitute(value, `header "${name}"`, false));
    // oxlint-disable-next-line iterate/simple-truthiness-check -- substitute() returns null for "no placeholder here"; a substituted-to-empty header ("") is a real change and must be written, not skipped
    if (substituted !== null) {
      headers.set(name, substituted);
      changed = true;
    }
  }
  return changed ? new Request(base, { headers }) : base;
}

const GITHUB_API_ORIGIN = "https://api.github.com";

async function githubAppJwtOf(
  material: SecretMaterial,
  placeholder: string,
  where: string,
  url: string,
): Promise<string> {
  if (where !== 'header "authorization"' || new URL(url).origin !== GITHUB_API_ORIGIN)
    throw new SecretRefused(
      `itx.fetch: ${placeholder} goes in the Authorization header of a request to ${GITHUB_API_ORIGIN} alone, not in ${where} to ${new URL(url).origin}`,
    );
  const app = v.safeParse(REFRESH_READS["github-app-installation"], material);
  if (!app.success)
    throw new SecretRefused(`itx.fetch: ${placeholder}: the secret holds no "appId" and "privateKey"`);
  return githubAppJwt(app.output.appId, app.output.privateKey).catch(() => {
    throw new SecretRefused(`itx.fetch: ${placeholder}: "privateKey" is no RSA private key in PEM`);
  });
}

export async function githubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  // GitHub hands out PKCS#1 keys; @octokit/auth-app signs with WebCrypto here, which takes PKCS#8
  const privateKey = createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "pem" });
  const { token } = await createAppAuth({ appId, privateKey: String(privateKey) })({ type: "app" });
  return token;
}

export function secretMaterialStringOf(material: SecretMaterial, field?: string): string | null {
  if (!field) return typeof material === "string" ? material : null;
  let value: unknown = material;
  for (const segment of field.split(".")) value = isRecord(value) ? value[segment] : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  return crypto.subtle.timingSafeEqual(left, right);
}

export async function hmacBytes(
  key: string | Uint8Array,
  payload: string | Uint8Array,
  algorithm: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    typeof key === "string" ? new TextEncoder().encode(key) : new Uint8Array(key),
    { name: "HMAC", hash: algorithm },
    false,
    ["sign"],
  );
  const bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, bytes as BufferSource));
}

export async function hmacSha256Hex(
  key: string | Uint8Array,
  payload: string | Uint8Array,
): Promise<string> {
  const bytes = await hmacBytes(key, payload, "SHA-256");
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifySecretHmac(
  key: string | Uint8Array | null,
  input: SecretHmacVerification,
): Promise<boolean> {
  if (!key) return false;
  const algorithm = input.algorithm ?? "SHA-256";
  const raw = input.signature.trim();
  const encoding =
    input.encoding ?? (algorithm === "SHA-1" && !/^[0-9a-fA-F]{40}$/.test(raw) ? "base64" : "hex");
  const digest = await hmacBytes(key, input.payload, algorithm);
  if (encoding === "base64") {
    const expected = btoa(String.fromCharCode(...digest));
    return secretsEqual(expected, raw);
  }
  const signature = raw.toLowerCase();
  const hexLen = algorithm === "SHA-1" ? 40 : 64;
  if (signature.length !== hexLen || !/^[0-9a-f]+$/.test(signature)) return false;
  const expected = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return secretsEqual(expected, signature);
}

export const SecretKeyDerivationInput = v.object({ info: v.pipe(v.string(), v.minLength(1)) });

export const SecretHmacSigningInput = v.object({
  payload: v.union([v.string(), v.instance(Uint8Array)]),
  field: v.optional(v.pipe(v.string(), v.minLength(1))),
  encoding: v.optional(v.picklist(["hex", "base64"])),
  derive: v.optional(SecretKeyDerivationInput),
});

export async function signSecretHmac(
  key: string | Uint8Array | null,
  input: SecretHmacSigning,
): Promise<string | null> {
  if (!key) return null;
  const hex = await hmacSha256Hex(key, input.payload);
  if (input.encoding !== "base64") return hex;
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes));
}

export async function verifySecretEquals(
  material: SecretMaterial,
  input: SecretEqualsVerification,
): Promise<boolean> {
  const expected = secretMaterialStringOf(material, input.field);
  if (!expected) return false;
  return secretsEqual(input.value, expected);
}

export function originPinned(url: string, urls: string[]): boolean {
  return urls.includes(new URL(url).origin);
}

export function pinRefusal(path: string, url: string, urls: string[]): SecretRefused {
  return new SecretRefused(
    `itx.fetch: the secret ${path} is pinned to ${urls.join(", ")} — not sent to ${new URL(url).origin}`,
  );
}

async function jsonRecordOf(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  return isRecord(body) ? body : {};
}

export function oauthTokenRequest(input: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  clientAuth: ClientAuth;
  params: Record<string, string | undefined>;
}): Request {
  const method = input.clientSecret ? input.clientAuth : "none";
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(input.params)) if (value) body.set(key, value);
  if (method !== "client_secret_basic") body.set("client_id", input.clientId);
  if (method === "client_secret_post") body.set("client_secret", input.clientSecret);
  return new Request(input.tokenEndpoint, {
    method: "POST",
    headers: {
      ...(method === "client_secret_basic" && {
        authorization: `Basic ${btoa(`${input.clientId}:${input.clientSecret}`)}`,
      }),
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    redirect: "manual",
  });
}

const ACCESS_TOKEN_EXPIRES_AT = "accessTokenExpiresAt";

export function accessTokenEnded(material: unknown, now = Date.now(), marginMs = 60_000): boolean {
  if (!isRecord(material)) return false;
  const at = material[ACCESS_TOKEN_EXPIRES_AT];
  return typeof at === "string" && Date.parse(at) - marginMs <= now;
}

export async function oauthTokensOf(
  response: Response,
  grant: string,
): Promise<{ accessToken: string; refreshToken?: string; accessTokenExpiresAt?: string }> {
  if (!response.ok) throw new Error(`${grant}: the token endpoint answered ${response.status}`);
  const data = await jsonRecordOf(response);
  if (typeof data.access_token !== "string")
    throw new Error(`${grant}: the token endpoint returned no access_token`);
  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === "string" && { refreshToken: data.refresh_token }),
    ...(typeof data.expires_in === "number" &&
      data.expires_in > 0 && {
        [ACCESS_TOKEN_EXPIRES_AT]: new Date(Date.now() + data.expires_in * 1000).toISOString(),
      }),
  };
}

export type ClientSecretOf = (clientSecret: string, tokenEndpoint: string) => Promise<string>;

// Pass only a bounded duration across vaults, never the upstream header text.
export function oauthRetryMs(response: Response): number {
  if (response.status !== 429 && response.status !== 503) return 0;
  const delay = retryAfterMs(response.headers.get("retry-after"));
  return delay ? Math.min(delay, 600_000) : response.status === 429 ? 30_000 : 0;
}

export class RefreshUnanswered extends Error {
  readonly retryMs: number;
  // Erasable syntax: no parameter properties.
  constructor(message: string, retryMs = 0) {
    super(message);
    this.retryMs = retryMs;
  }
}

export async function refreshSecretMaterial(
  refresh: Extract<SecretRefresh, { kind: "oauth-refresh-token" }>,
  material: SecretMaterial | null,
  fetchFn: (request: Request) => Promise<Response>,
  clientSecretOf: ClientSecretOf,
): Promise<Record<string, unknown>> {
  const record = typeof material === "object" && material ? material : {};
  const reads = v.safeParse(REFRESH_READS[refresh.kind], record);
  if (!reads.success)
    throw new Error(
      `${refresh.kind}: the secret's material has no "${String(reads.issues[0]?.path?.[0]?.key)}"`,
    );
  const { refreshToken, clientId, clientSecret = "" } = reads.output;
  const request = oauthTokenRequest({
    tokenEndpoint: refresh.tokenEndpoint,
    clientId,
    clientSecret: await clientSecretOf(clientSecret, refresh.tokenEndpoint),
    clientAuth: refresh.clientAuth || "client_secret_basic",
    params: {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource: refresh.resource,
    },
  });
  const response = await fetchFn(request).catch(() => {
    throw new RefreshUnanswered(`${refresh.kind}: the token endpoint did not answer`);
  });
  if (response.status === 408 || response.status === 429 || response.status >= 500)
    throw new RefreshUnanswered(
      `${refresh.kind}: the token endpoint answered ${response.status}`,
      oauthRetryMs(response),
    );
  const { [ACCESS_TOKEN_EXPIRES_AT]: _ended, ...kept } = record;
  return { ...kept, ...(await oauthTokensOf(response, refresh.kind)) };
}
