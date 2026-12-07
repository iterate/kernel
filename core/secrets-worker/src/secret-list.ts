import type { SecretDescription } from "iterate/workers";

const ASKED_AT_ONCE = 16;

type ListDeps = {
  list: { paths(): Promise<string[]> };
  secretOf: (path: string) => {
    describe(path: string): Promise<SecretDescription>;
    keepListed(path: string): Promise<void>;
  };
};

export async function listSetSecrets(deps: ListDeps): Promise<SecretDescription[]> {
  const paths = (await deps.list.paths()).sort();
  const described: SecretDescription[] = [];
  for (let from = 0; from < paths.length; from += ASKED_AT_ONCE)
    described.push(
      ...(await Promise.all(
        paths.slice(from, from + ASKED_AT_ONCE).map(async (path) => {
          const secret = deps.secretOf(path);
          const description = await secret.describe(path);
          if (!description.set) await secret.keepListed(path);
          return description;
        }),
      )),
    );
  return described.filter((secret) => secret.set);
}
