import type { Principal } from "iterate/principal";

/** A PERSON'S OWN PAGE NAME, under which their pages lend: `itx.page.<person>`, where the person
 *  is their id (`actor`), never their address, since every caller of the context reads the names
 *  of its lends (`rpcStubs.list`, the `rpc-stub-attached` events). A person with no address (a
 *  guest, a member of another mind) is `guest_<id>`, so a guest's name is never a member's. A
 *  page reads the name from `whoami().pageName` (a person's view, and a member's own itx), so
 *  @iterate-com/stdlib's copy (ui/start/index.js `personFromWhoami`) serves an older kernel alone. */
export function pageNameOf(who: Principal): string {
  const reserved = ["constructor", "prototype", "__proto__"];
  const segment = (text: string, otherwise: string) => {
    const lower = text.trim().toLowerCase();
    const cleaned = lower.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!cleaned || reserved.includes(lower) || reserved.includes(cleaned)) return otherwise;
    return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
  };
  return `itx.page.${who.email?.trim() ? segment(who.actor, "member") : `guest_${segment(who.actor, "anon")}`}`;
}
