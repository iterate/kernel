import { ITX_SILENCE } from "iterate/lib";

export const SILENCE = ITX_SILENCE;

export function endWhenSilent(input: { probe: () => void; active?: () => void; end: (silentForMs: number) => void }) {
  let heardAt = Date.now();
  let probedAt: number | undefined;
  const check = setInterval(() => {
    const now = Date.now();
    if (probedAt === undefined) {
      if (now - heardAt < SILENCE.silentMs) {
        input.active?.();
        return;
      }
      probedAt = now;
      input.probe();
      return;
    }
    if (now - probedAt < SILENCE.answerWithinMs) return;
    clearInterval(check);
    input.end(now - heardAt);
  }, SILENCE.checkEveryMs);
  return {
    heard() {
      heardAt = Date.now();
      probedAt = undefined;
    },
    stop: () => clearInterval(check),
  };
}
