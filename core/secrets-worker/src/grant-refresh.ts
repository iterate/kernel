import type {
  GrantRefreshed,
  GrantsRefreshed,
  SecretAnswer,
  SecretDescription,
} from "iterate/workers";
import type { GrantRefresh } from "./secret/durable-object.ts";

const GRANTS_IN_ONE_CALL = 20;

type RefreshDeps = {
  set(): Promise<SecretDescription[]>;
  refresh(path: string): Promise<SecretAnswer<GrantRefresh>>;
};

export async function refreshBrokeredGrants(
  deps: RefreshDeps,
  after = "",
): Promise<SecretAnswer<GrantsRefreshed>> {
  const grants = (await deps.set())
    .filter((secret) => secret.refresh === "oauth-refresh-token" && secret.path > after)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!grants.length) return { result: { grants: [] }, facts: [] };
  const asked = grants.slice(0, GRANTS_IN_ONE_CALL);
  const rows: GrantRefreshed[] = [];
  const allFacts: SecretAnswer<GrantsRefreshed>["facts"] = [];
  for (const { path } of asked) {
    const { result, facts } = await deps
      .refresh(path)
      .catch((error: unknown) => thrown(path, error));
    if (result.outcome === "not-a-brokered-grant") continue;
    rows.push(
      result.outcome === "failed" ? { path, ...result } : { path, outcome: result.outcome },
    );
    allFacts.push(...facts);
  }
  const next = grants.length > asked.length ? asked.at(-1)?.path : undefined;
  return { result: { grants: rows, next }, facts: allFacts };
}

// A throwing grant must not abort the walk for grants behind it.
function thrown(path: string, error: unknown): SecretAnswer<GrantRefresh> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    result: { outcome: "failed", error: message },
    facts: [
      {
        path,
        events: [
          {
            type: "events.iterate.com/secret/refreshed",
            payload: { kind: "oauth-refresh-token", ok: false, error: message },
          },
        ],
      },
    ],
  };
}
