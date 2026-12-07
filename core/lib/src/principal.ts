import { z } from "zod";
import { codedError } from "./lib.ts";
import { isMindControlPlaneHostname } from "./signed.ts";

export type Principal = {
  actor: string;
  email?: string;
  name?: string;
  impersonatedBy?: { actor: string; email: string };
  kind?: "mind" | "guest";
  hostname?: string;
};

export const ITX_PRINCIPAL_HEADER = "x-itx-principal";

export const ITX_MIND_HEADER = "x-itx-mind";

export const ITX_GRANT_HEADER = "x-itx-grant";

export const ITX_EXPIRES_HEADER = "x-itx-expires";

export type Lender = { actor: string; key: string; provide: string };

export const SignInMethod = z.enum(["passkey", "email", "guest", "mind"]);
export type SignInMethod = z.infer<typeof SignInMethod>;

export type Person = AddressedPerson | Guest | MindPerson;

export type AddressedPerson = {
  userId: string;
  email: string;
  name: string;
  method: "passkey" | "email";
  impersonatedBy?: { actor: string; email: string };
};

export type Guest = {
  userId: string;
  email: "";
  name: string;
  method: "guest";
  impersonatedBy?: undefined;
};

export type MindPerson = {
  userId: string;
  email: "";
  name: string;
  method: "mind";
  mind: { id: string; hostname: string; userId: string };
  impersonatedBy?: undefined;
};

export const ITX_PERSON_HEADER = "x-itx-person";

export const MEMBER_HINT_COOKIE = "iterate-member";

export const DISPLAY_NAME_MAX_CHARACTERS = 40;

export const displayNameOf = (text: string) =>
  [
    ...text
      .normalize("NFKC")
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
      .trim(),
  ]
    .slice(0, DISPLAY_NAME_MAX_CHARACTERS)
    .join("")
    .trim();

export const stampJsonOf = (stamp: unknown) =>
  JSON.stringify(stamp).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const StampedPerson = z.discriminatedUnion("method", [
  z.object({
    userId: z.string().min(1),
    email: z.string(),
    method: z.enum(["passkey", "email"]),
    name: z.string(),
    impersonatedBy: z.object({ actor: z.string().min(1), email: z.string() }).optional(),
  }),
  z.object({
    userId: z.string().min(1),
    email: z.literal(""),
    method: z.literal("guest"),
    name: z.string(),
  }),
  z.object({
    userId: z.string().min(1),
    email: z.literal(""),
    method: z.literal("mind"),
    name: z.string(),
    mind: z.strictObject({
      id: z.string().regex(/^[0-9a-f]{64}$/),
      hostname: z.string().refine(isMindControlPlaneHostname),
      userId: z.string().min(1),
    }),
  }),
]);

export function stampedPersonOf(request: Request): Person | null {
  const stamped = request.headers.get(ITX_PERSON_HEADER);
  if (!stamped) return null;
  const person = StampedPerson.parse(JSON.parse(stamped));
  return { ...person, name: displayNameOf(person.name) };
}

export const nameInEmail = (email: string) => displayNameOf(email.split("@")[0] || "");

export const MemberPrincipal = z.object({
  actor: z.string().min(1),
  email: z.string().optional(),
  impersonatedBy: z.object({ actor: z.string(), email: z.string() }).optional(),
  kind: z.never().optional(),
  hostname: z.never().optional(),
});
export type MemberPrincipal = z.infer<typeof MemberPrincipal>;

export const memberPrincipalOf = (principal: Principal): MemberPrincipal =>
  MemberPrincipal.parse(principal);

const MindPrincipal = z.strictObject({
  actor: z.string().regex(/^[0-9a-f]{64}$/, "a mind's id: 64 lower-case hex"),
  kind: z.literal("mind"),
  hostname: z.string().refine(isMindControlPlaneHostname, "a mind's control-plane hostname"),
});
export type MindPrincipal = z.infer<typeof MindPrincipal>;

export function principalStampOf(headers: Headers): {
  principal: MemberPrincipal | null;
  mind: MindPrincipal | undefined;
} {
  const principal = stampIn(headers, ITX_PRINCIPAL_HEADER, MemberPrincipal) || null;
  const mind = stampIn(headers, ITX_MIND_HEADER, MindPrincipal);
  if (principal && mind)
    throw new Error(`a member and a mind are stamped on one request: a defect`);
  return { principal, mind };
}

function stampIn<T>(headers: Headers, name: string, schema: z.ZodType<T>): T | undefined {
  const stamped = headers.get(name);
  // oxlint-disable-next-line iterate/simple-truthiness-check -- absent (null) is nobody, present and empty is a defect: the two must not collapse
  if (stamped === null) return undefined;
  if (!stamped) throw new Error(`${name} is present and empty: a defect`);
  return schema.parse(JSON.parse(stamped));
}

export function stampedExpiryOf(request: Request): number | null {
  const seconds = Number(request.headers.get(ITX_EXPIRES_HEADER));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

export function stampedCallerOf(request: Request): {
  principal: MemberPrincipal | null;
  mind: MindPrincipal | undefined;
  grant: string | undefined;
  person: Person | undefined;
} {
  const { principal, mind } = principalStampOf(request.headers);
  const grant = request.headers.get(ITX_GRANT_HEADER) || undefined;
  const person = stampedPersonOf(request) || undefined;
  if (mind && grant)
    throw new Error(`a grant is stamped beside a mind (${ITX_MIND_HEADER}): a defect`);
  if (mind && person)
    throw new Error(`a person is stamped beside a mind (${ITX_MIND_HEADER}): a defect`);
  return { principal, mind, grant, person };
}

export const ServiceCaller = z.object({
  mind: z.string(),
  path: z.string(),
  call: z.string(),
  principal: MemberPrincipal.optional(),
  grant: z.string().optional(),
  onBehalfOf: z
    .object({
      principal: MemberPrincipal.extend({
        name: z.string().optional(),
        kind: z.enum(["mind", "guest"]).optional().catch(undefined),
      }),
      grant: z.string().optional(),
      run: z.string().optional(),
      call: z.string().optional(),
    })
    .optional(),
});
export type ServiceCaller = z.infer<typeof ServiceCaller>;

export function serviceCallerOf(value: unknown): ServiceCaller {
  const parsed = ServiceCaller.safeParse(value);
  if (parsed.success) return parsed.data;
  throw codedError(
    "INVALID_INPUT",
    `not a mind's call: the first argument is no ServiceCaller (${parsed.error.message})`,
  );
}

export function asAPersonReads(value: unknown, viewer: string): unknown {
  if (Array.isArray(value)) {
    const read = value.map((item) => asAPersonReads(item, viewer));
    if (read.every((item, index) => item === value[index])) return value;
    return read;
  }
  if (!isJsonObject(value) || value.actor === viewer) return value;
  const someone = namesSomeone(value);
  const ofTheViewer = isJsonObject(value.principal) && value.principal.actor === viewer;
  const read: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const theirsAlone =
      key === "lentBy" ||
      (someone && (key === "email" || key === "impersonatedBy")) ||
      (key === "grant" && !ofTheViewer);
    if (!theirsAlone) read[key] = asAPersonReads(field, viewer);
  }
  if (someone && typeof value.email === "string" && typeof value.name !== "string") {
    const name = nameInEmail(value.email);
    if (name) read.name = name;
  }
  if (
    isLiveStateDelta(value) &&
    (read.patch !== value.patch || value.patch.some(patchesWhatAPersonDoesNotRead))
  )
    read.patch = null;
  const same =
    Object.keys(read).length === Object.keys(value).length &&
    Object.entries(read).every(([key, field]) => field === value[key]);
  if (same) return value;
  return read;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line iterate/simple-truthiness-check -- a guard over `unknown`: the value has no declared type to trust
  if (!value || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const namesSomeone = (value: Record<string, unknown>) => typeof value.actor === "string";

const isLiveStateDelta = (
  value: Record<string, unknown>,
): value is Record<string, unknown> & { patch: unknown[] } =>
  Array.isArray(value.patch) &&
  typeof value.from === "number" &&
  (typeof value.to === "number" || typeof value.rev === "number");

const PatchOperation = z.object({ path: z.string() });

function patchesWhatAPersonDoesNotRead(operation: unknown): boolean {
  const parsed = PatchOperation.safeParse(operation);
  if (!parsed.success) return true;
  return parsed.data.path
    .split("/")
    .some((key) => ["email", "impersonatedBy", "grant", "lentBy"].includes(key));
}
