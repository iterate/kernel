import {
  canonicalItxExpressionPrefix,
  type ItxExpressionInput,
  itxExpressionStepName,
  normalizedItxExpression,
  parseItxExpressionPrefix,
} from "iterate/expression";

export function isLendOf(resolved: ItxExpressionInput, match: ItxExpressionInput): boolean {
  const [scope, builtins, stubs, get, ...further] = normalizedItxExpression(resolved);
  return (
    further.length === 0 &&
    scope === "itx" &&
    builtins === "builtins" &&
    stubs === "rpcStubs" &&
    Array.isArray(get) &&
    get[0] === "get" &&
    get[1] === canonicalItxExpressionPrefix(match)
  );
}

export function nameIsFree(
  own: ItxExpressionInput,
  rows: readonly { match: ItxExpressionInput; target: ItxExpressionInput | null }[],
): boolean {
  const namesOf = (name: ItxExpressionInput) =>
    parseItxExpressionPrefix(name).map((step) => itxExpressionStepName(step));
  const mine = namesOf(own);
  return rows.every(({ match, target }) => {
    const theirs = namesOf(match);
    if (theirs.length < 2) return true;
    const shared = Math.min(mine.length, theirs.length);
    if (!mine.slice(0, shared).every((name, index) => name === theirs[index])) return true;
    return theirs.length === mine.length && !!target && isLendOf(target, own);
  });
}

export function lendRefusal(match: ItxExpressionInput, roots: ReadonlySet<string>): string | null {
  const steps = parseItxExpressionPrefix(match);
  const name = itxExpressionStepName(steps[1]);
  if (steps[0] !== "itx" || !name) return "a lend names what it lends, as itx.<name>";
  if (name === "builtins" || name === "config" || roots.has(name))
    return `itx.${name} is the platform's own name, and a lent stub never takes it: lend under a name of your own`;
  return null;
}
