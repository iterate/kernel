import type { ActorDescription, RewriteRuleListEntry } from "iterate/api";
import type { ItxExpression } from "iterate/expression";
import { codedError } from "iterate/lib";

// Only a zero-argument call on a named actor. In particular secrets.describe(path)
// and methods on a returned handle belong to that actor.
export function actorQuery(call: ItxExpression) {
  const last = call.at(-1);
  if (!Array.isArray(last) || last[0] !== "describe" || last.length !== 1 || call[0] !== "itx" || call[1] === "builtins")
    return;
  let i = 1;
  while (Array.isArray(call[i]) && call[i][0] === "cd") i++;
  const names = call.slice(i, -1);
  if (names.some((step) => typeof step !== "string")) return;
  return { base: call.slice(0, i), name: ["itx", ...names].join(".") };
}

export function describeActor(
  name: string,
  rows: RewriteRuleListEntry[],
  lookup: (actor: { name: string; description: string; lent: boolean }) => Promise<string>,
): ActorDescription | Promise<ActorDescription> {
  const visible = rows.filter((r) => r.target && r.match !== "itx" && r.match !== "itx.describe");
  const actor = visible.find((r) => r.match === name);
  const children = visible.filter((r) => r.match.startsWith(name + ".")).map((r) => r.match);
  if (!actor && name !== "itx" && !children.length)
    throw codedError("NO_ITX_EXPRESSION_MATCH", `No visible actor ${name}. See await itx.describe()`);
  const description = actor?.description || (actor ? `RPC actor ${name}` : children.sort().join("\n") || name);
  if (actor?.typescript) return { description, typescript: actor.typescript };
  if (actor && rows.some((r) => r.match === "itx.describe" && r.target && r.byConfig)) {
    return lookup({ name, description, lent: !!actor.lentBy }).then((typescript) => {
      if (typeof typescript !== "string" || !/\binterface\s+Actor\b/.test(typescript))
        throw codedError("INVALID_INPUT", `${name} did not provide its TypeScript interface`);
      return { description, typescript };
    });
  }
  if (actor) {
    if (actor.target === "itx.builtins." + name.slice(4)) {
      const source = `import("iterate/api").IterateContextApi[${JSON.stringify(name.slice(4))}]`;
      return { description, typescript: `type Contract = ${source};\ninterface Actor extends Contract {}` };
    }
    throw codedError("INVALID_INPUT", `${name} needs a TypeScript interface on its rewrite rule`);
  }
  const fields = (paths: string[]): string => {
    const groups = new Map<string, string[]>();
    for (const path of paths) {
      const [key, ...rest] = path.split(".");
      if (!groups.has(key)) groups.set(key, []);
      if (rest.length) groups.get(key)!.push(rest.join("."));
    }
    return [...groups].map(([key, sub]) =>
      `${JSON.stringify(key)}: Describable${sub.length ? " & { " + fields(sub) + " }" : ""};`,
    ).join(" ");
  };
  return {
    description,
    typescript: [
      "interface Describable { describe(): Promise<{ description: string; typescript: string }> }",
      "interface Actor extends Describable {",
      fields(children.map((path) => path.slice(name.length + 1))),
      "}",
    ].join("\n"),
  };
}
