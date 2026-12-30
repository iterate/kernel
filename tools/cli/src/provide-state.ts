// provide-state.ts — WHAT `iterate provide --json` PRINTS: one of these per line on stdout, at
// each change of state, so a program that keeps a lend (the Mac app) reads the state and not the
// human lines (those stay on stderr). The states, in order of a lend's life:
//
//   connecting    the process asks for its first connection
//   notAllowed    the mind refused the key: no member allowed it yet (with the link), or
//                 a member removed it
//   incompatible  this CLI and the mind disagree on the protocol: one of them is too old
//   live          the name is lent (`again` after a reconnect)
//   reconnecting  the connection closed: printed before each wait, by RECONNECT_DELAYS_MS
//   stopped       it ends: Ctrl-C, or every attempt failed, or another error
import * as v from "valibot";

export const ProvideState = v.variant("state", [
  v.object({ state: v.literal("connecting"), mind: v.string(), name: v.string() }),
  v.object({
    state: v.literal("live"),
    mind: v.string(),
    /** how the mind calls it: `itx.<name>`, or through a sandbox's context */
    name: v.string(),
    again: v.boolean(),
  }),
  v.object({
    state: v.literal("reconnecting"),
    /** this attempt, 1 to `of` */
    attempt: v.pipe(v.number(), v.safeInteger()),
    of: v.pipe(v.number(), v.safeInteger()),
    inMs: v.pipe(v.number(), v.safeInteger()),
    lastFailure: v.string(),
  }),
  v.object({
    state: v.literal("notAllowed"),
    why: v.string(),
    /** where a member allows the key */
    link: v.optional(v.string()),
    /** false: the CLI refuses immediately with the enrolment link instead of waiting */
    waiting: v.boolean(),
  }),
  v.object({ state: v.literal("incompatible"), why: v.string() }),
  v.object({
    state: v.literal("stopped"),
    why: v.string(),
    reason: v.optional(v.picklist(["revoked", "replaced", "closed", "recalled"])),
  }),
]);
export type ProvideState = v.InferOutput<typeof ProvideState>;

/** A refusal that no retry changes: the mind's own answer about the key or the protocol. `provide`
 *  ends at once with it, and `--json` prints its state. */
export class ProvideRefusal extends Error {
  readonly state: Extract<ProvideState, { state: "notAllowed" | "incompatible" }>;
  constructor(message: string, state: ProvideRefusal["state"]) {
    super(message);
    this.state = state;
  }
}

/** The state that ends the process with `error`. */
export function finalStateOf(error: unknown): ProvideState {
  if (error instanceof ProvideRefusal) return error.state;
  return { state: "stopped", why: error instanceof Error ? error.message : String(error) };
}
