import type { AuthService, MindTarget } from "iterate/workers";

const ROUNDS = 8;

// Per-mind order matters (`/` folds each record after the one before it), so one failure stops that mind id.
async function identityFactsDelivered(
  auth: Pick<AuthService, "identityFactsToDeliver" | "identityFactsDelivered">,
  append: (events: Parameters<MindTarget["append"]>[1]) => Promise<unknown>,
): Promise<boolean> {
  try {
    for (let round = 0; round < ROUNDS; round++) {
      const facts = await auth.identityFactsToDeliver();
      if (facts.length === 0) return true;
      const stored: string[] = [];
      const failed: { id: string; error: string }[] = [];
      const mindsToLeave = new Set<string>();
      for (const fact of facts) {
        if (fact.mind && mindsToLeave.has(fact.mind)) continue;
        try {
          await append([fact.event]);
          stored.push(fact.id);
        } catch (error) {
          failed.push({ id: fact.id, error: String(error).slice(0, 200) });
          if (fact.mind) mindsToLeave.add(fact.mind);
        }
      }
      if (stored.length > 0) await auth.identityFactsDelivered(stored);
      if (failed.length > 0) {
        console.warn({
          event: "boundary.identity-facts-owed",
          message:
            "identity facts could not be appended on / and stay owed: the next record posted to the intake delivers them",
          failed,
        });
        return false;
      }
    }
    return (await auth.identityFactsToDeliver()).length === 0;
  } catch (error) {
    console.warn({
      event: "boundary.identity-facts-owed",
      message:
        "the delivery of identity facts to / stopped and what is left stays owed: the next record posted to the intake delivers it",
      error: String(error).slice(0, 200),
    });
    return false;
  }
}

export function identityIntakeAnswer(
  answer: Response,
  auth: Pick<AuthService, "identityFactsToDeliver" | "identityFactsDelivered">,
  append: (events: Parameters<MindTarget["append"]>[1]) => Promise<unknown>,
  waitUntil: (work: Promise<unknown>) => void,
): Response {
  waitUntil(identityFactsDelivered(auth, append));
  return answer;
}
