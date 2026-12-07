import type { Principal } from "iterate/principal";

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
