import * as v from "valibot";
import { codedError } from "./lib.ts";
import { isMindControlPlaneHostname } from "./signed.ts";

export type Principal = {
  actor: string;
  email?: string;
  name?: string;
  impersonatedBy?: { actor: string; email: string };
  kind?: "mind" | "guest" | "anonymous";
  hostname?: string;
};

export const ITX_PRINCIPAL_HEADER = "x-itx-principal";

export const ITX_MIND_HEADER = "x-itx-mind";

export const ITX_GRANT_HEADER = "x-itx-grant";

export const ITX_EXPIRES_HEADER = "x-itx-expires";

export type Lender = { actor: string; key: string; provide: string; approvedBy?: string };

export const SignInMethod = v.picklist(["passkey", "email", "guest", "mind", "anonymous"]);
export type SignInMethod = v.InferOutput<typeof SignInMethod>;

export type Person = AddressedPerson | Guest | MindPerson | AnonymousPerson;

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

export type AnonymousPerson = {
  userId: string;
  email: "";
  name: string;
  method: "anonymous";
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

const StampedPerson = v.variant("method", [
  v.object({
    userId: v.pipe(v.string(), v.minLength(1)),
    email: v.string(),
    method: v.picklist(["passkey", "email"]),
    name: v.string(),
    impersonatedBy: v.optional(v.object({ actor: v.pipe(v.string(), v.minLength(1)), email: v.string() })),
  }),
  v.object({
    userId: v.pipe(v.string(), v.minLength(1)),
    email: v.literal(""),
    method: v.literal("guest"),
    name: v.string(),
  }),
  v.object({
    userId: v.pipe(v.string(), v.minLength(1)),
    email: v.literal(""),
    method: v.literal("anonymous"),
    name: v.string(),
  }),
  v.object({
    userId: v.pipe(v.string(), v.minLength(1)),
    email: v.literal(""),
    method: v.literal("mind"),
    name: v.string(),
    mind: v.strictObject({
      id: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
      hostname: v.pipe(v.string(), v.check(isMindControlPlaneHostname)),
      userId: v.pipe(v.string(), v.minLength(1)),
    }),
  }),
]);

export function stampedPersonOf(request: Request): Person | null {
  const stamped = request.headers.get(ITX_PERSON_HEADER);
  if (!stamped) return null;
  const person = v.parse(StampedPerson, JSON.parse(stamped));
  return { ...person, name: displayNameOf(person.name) };
}

export const nameInEmail = (email: string) => displayNameOf(email.split("@")[0] || "");

export const MemberPrincipal = v.object({
  actor: v.pipe(v.string(), v.minLength(1)),
  email: v.optional(v.string()),
  impersonatedBy: v.optional(v.object({ actor: v.string(), email: v.string() })),
  kind: v.optional(v.never()),
  hostname: v.optional(v.never()),
});
export type MemberPrincipal = v.InferOutput<typeof MemberPrincipal>;

export const memberPrincipalOf = (principal: Principal): MemberPrincipal =>
  v.parse(MemberPrincipal, principal);

const MindPrincipal = v.strictObject({
  actor: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "a mind's id: 64 lower-case hex")),
  kind: v.literal("mind"),
  hostname: v.pipe(v.string(), v.check(isMindControlPlaneHostname, "a mind's control-plane hostname")),
});
export type MindPrincipal = v.InferOutput<typeof MindPrincipal>;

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

function stampIn<T>(headers: Headers, name: string, schema: v.GenericSchema<unknown, T>): T | undefined {
  const stamped = headers.get(name);
  // oxlint-disable-next-line iterate/simple-truthiness-check -- absent (null) is nobody, present and empty is a defect: the two must not collapse
  if (stamped === null) return undefined;
  if (!stamped) throw new Error(`${name} is present and empty: a defect`);
  return v.parse(schema, JSON.parse(stamped));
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

export const ServiceCaller = v.object({
  mind: v.string(),
  path: v.string(),
  call: v.string(),
  principal: v.optional(MemberPrincipal),
  grant: v.optional(v.string()),
  onBehalfOf: v.optional(v.object({
      principal: v.object({ ...MemberPrincipal.entries,
        name: v.optional(v.string()),
        kind: v.fallback(v.optional(v.picklist(["mind", "guest"])), undefined),
        hostname: v.optional(v.string()),
      }),
      grant: v.optional(v.string()),
      run: v.optional(v.string()),
      call: v.optional(v.string()),
    })),
});
export type ServiceCaller = v.InferOutput<typeof ServiceCaller>;

export function serviceCallerOf(value: unknown): ServiceCaller {
  const parsed = v.safeParse(ServiceCaller, value);
  if (parsed.success) return parsed.output;
  throw codedError(
    "INVALID_INPUT",
    `not a mind's call: the first argument is no ServiceCaller (${parsed.issues[0].message})`,
  );
}
