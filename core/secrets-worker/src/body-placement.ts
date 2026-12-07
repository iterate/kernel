import type { SecretBodyField } from "iterate/api";
import { SECRET_PLACEHOLDER } from "iterate/secret-placeholder";
import { HELD_BODY_LIMIT, type HeldFills, methodsOf } from "./approval.ts";
import { isRecord, SecretRefused, type SecretResolver, secretValueOf } from "./secrets.ts";

/** THE FIELDS OF A REQUEST'S BODY THAT A SECRET FILLS: those of its body fields whose method and
 *  URL are the request's. The URL is compared as written, less a fragment, which is not sent: a
 *  query, or a path that a host may read another way, matches none. Every method that a host may
 *  take the request for is that method (./approval.ts `methodsOf`). Empty: the body is not the
 *  secrets Worker's to read, and leaves as written, with no value in it. */
export const fieldsToFill = (
  bodyFields: readonly SecretBodyField[] | undefined,
  request: { method: string; url: string; headers: Headers },
): string[] =>
  (bodyFields || [])
    .filter(
      ({ method, url }) =>
        request.url.split("#")[0] === url && methodsOf(request).every((taken) => taken === method),
    )
    .map(({ field }) => field);

/** WHETHER THE BODY THAT A REQUEST FILLS IS A FORM (`SecretBodyField.form`), and no JSON. The
 *  fields of one method and URL are all of one kind (./secrets.ts `secretUseOf`). */
export const fillsForm = (
  bodyFields: readonly SecretBodyField[] | undefined,
  request: { method: string; url: string; headers: Headers },
): boolean =>
  (bodyFields || []).some(
    ({ method, url, form }) =>
      form === true &&
      request.url.split("#")[0] === url &&
      methodsOf(request).every((taken) => taken === method),
  );

export const leavesAsRead = (
  meant: HeldFills | undefined,
  version: number | undefined,
  toFill: readonly string[],
): boolean => (meant ? meant.version === version : !toFill.length);

export function bodyToFill(
  headers: Headers,
  text: string | null,
  fields: readonly string[],
  form = false,
): {
  type: string;
  places: { field: string; match: RegExpExecArray; set: (value: string) => void }[];
  written: () => string;
} {
  const kind = form
    ? "a form (content-type: application/x-www-form-urlencoded"
    : "JSON (content-type: application/json";
  const refused = (reason: string) =>
    new SecretRefused(
      `itx.fetch: ${reason}. A request with this method to this URL puts the secret into its body: the body is ${kind}, UTF-8, at most ${HELD_BODY_LIMIT / 1024 / 1024} MiB) with the placeholder as the whole ${form ? "value of the field" : "string value of"} ${fields.join(" or ")}${form ? ", written once" : ""}.`,
    );
  // oxlint-disable-next-line iterate/simple-truthiness-check -- null is a body that could not be read, and "" is no body: each has its own refusal
  if (text === null) throw refused("this body is too large, or is no UTF-8 text");
  if (!text) throw refused("this request has no body");
  const type = headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const whole = (value: unknown) => {
    if (typeof value !== "string") return undefined;
    const [match, ...more] = value.matchAll(SECRET_PLACEHOLDER);
    return match && !more.length && match[0].length === value.length ? match : undefined;
  };
  if (form) {
    if (type.toLowerCase() !== FORM_TYPE) throw refused("the content type of this body is no form");
    const params = new URLSearchParams(text);
    const places = fields.flatMap((field) => {
      const values = params.getAll(field);
      const match = values.length === 1 ? whole(values[0]) : undefined;
      return match ? [{ field, match, set: (value: string) => params.set(field, value) }] : [];
    });
    if (!places.length) throw refused("this body has no placeholder there");
    return { type: FORM_TYPE, places, written: () => params.toString() };
  }
  if (!/^application\/(?:[\w.-]+\+)?json$/i.test(type))
    throw refused("the content type of this body is not JSON");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw refused("this body is no JSON");
  }
  const places = fields.flatMap((field) => {
    const keys = field.split(".");
    const key = keys.pop() ?? "";
    let parent = json;
    for (const step of keys)
      parent = isRecord(parent) && Object.hasOwn(parent, step) ? parent[step] : undefined;
    const match = isRecord(parent) && Object.hasOwn(parent, key) ? whole(parent[key]) : undefined;
    if (!isRecord(parent) || !match) return [];
    const holder = parent;
    return [{ field, match, set: (value: string) => void (holder[key] = value) }];
  });
  if (!places.length) throw refused("this body has no placeholder there");
  return { type, places, written: () => JSON.stringify(json) };
}

const FORM_TYPE = "application/x-www-form-urlencoded";

export async function withBodyFilled(
  request: Request,
  fields: readonly string[],
  resolve: SecretResolver,
  form = false,
): Promise<Request> {
  const { type, places, written } = bodyToFill(
    request.headers,
    await textOf(request.body),
    fields,
    form,
  );
  for (const { match, set } of places)
    set(await secretValueOf(match, "the request body", request.url, resolve));
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", type);
  return new Request(request, { headers, body: written() });
}

export async function textOf(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body || []) {
    size += chunk.byteLength;
    if (size > HELD_BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await new Blob(chunks).arrayBuffer(),
    );
  } catch {
    return null;
  }
}
