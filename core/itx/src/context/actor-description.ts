import type { ActorDescription, RewriteRuleListEntry } from "iterate/api";
import { parse, type ItxExpression } from "iterate/expression";
import { codedError } from "iterate/lib";

// Only a zero-argument call on a named actor. In particular secrets.describe(path)
// and methods on a returned handle belong to that actor.
export function actorQuery(call: ItxExpression) {
  const last = call.at(-1);
  if (!Array.isArray(last) || last[0] !== "describe" || last.length !== 1 || call[0] !== "itx")
    return;
  let i = 1;
  while (Array.isArray(call[i]) && call[i][0] === "cd") i++;
  const names = call.slice(i, -1);
  if (names[0] === "builtins" || names.some((step) => typeof step !== "string")) return;
  return { base: call.slice(0, i), name: ["itx", ...names].join(".") };
}

// Pass only the published worker key to the type provider, never the source or RPC credentials.
function publishedWorkerKey(row: RewriteRuleListEntry): string | undefined {
  if (!row.byConfig || row.lentBy || !row.target?.includes(".workers.get(")) return;
  const get = parse(row.target, { holes: true }).at(-1);
  if (!Array.isArray(get) || get[0] !== "get") return;
  const key = (get[1] as { cacheKey?: unknown } | undefined)?.cacheKey;
  return typeof key === "string" ? key : undefined;
}

export async function describeActor(
  name: string,
  rows: RewriteRuleListEntry[],
  lookup: (actor: { name: string; description: string; lent: boolean; workerKey?: string }) => Promise<string>,
): Promise<ActorDescription> {
  const visible = rows.filter((r) => r.target && r.match !== "itx" && r.match !== "itx.describe");
  const actor = visible.find((r) => r.match === name);
  const children = visible.filter((r) => r.match.startsWith(name + ".")).map((r) => r.match);
  if (!actor && name !== "itx" && !children.length)
    throw codedError("NO_ITX_EXPRESSION_MATCH", `No visible actor ${name}. See await itx.describe()`);
  const description = actor?.description || (actor ? `RPC actor ${name}` : children.sort().join("\n") || name);
  if (actor?.typescript) return { description, typescript: actor.typescript };
  if (actor) {
    const builtin = !actor.lentBy && /^itx\.builtins\.(\w+)$/.exec(actor.target || "")?.[1];
    if (rows.some((r) => r.match === "itx.describe" && r.target && r.byConfig)) {
      const typescript = await lookup({
        name: builtin ? "itx." + builtin : name,
        description,
        lent: !!actor.lentBy,
        workerKey: publishedWorkerKey(actor),
      });
      if (typeof typescript !== "string" || !/\binterface\s+Actor\b/.test(typescript))
        throw codedError("INVALID_INPUT", `${name} did not provide its TypeScript interface`);
      return { description, typescript };
    }
    // A bare kernel has no installed type provider.
    if (builtin) {
      const source = `import("iterate/api").IterateContextApi[${JSON.stringify(builtin)}]`;
      return { description, typescript: `type Contract = ${source};\ninterface Actor extends Contract {}` };
    }
    throw codedError("INVALID_INPUT", `${name} needs a TypeScript interface on its rewrite rule`);
  }
  const keys = new Set(children.map((path) => path.slice(name.length + 1).split(".")[0]));
  return {
    description,
    typescript: [
      "interface Describable { describe(): Promise<{ description: string; typescript: string }> }",
      "interface Actor extends Describable {",
      ...[...keys].map((key) => `  ${JSON.stringify(key)}: Describable;`),
      "}",
    ].join("\n"),
  };
}
