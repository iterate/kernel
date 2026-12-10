import { RpcTarget } from "capnweb";
import {
  type ClientRpcStub,
  type IterateContextRpcTarget,
  type LentFetchHolder,
  lendRefusal,
  nameIsFree,
} from "core-itx";
import { canonicalItxExpressionPrefix, type ItxExpressionInput } from "iterate/expression";
import { codedError } from "iterate/lib";
import type { Lender } from "iterate/principal";
import { z } from "zod";

type LentRoot = Pick<IterateContextRpcTarget, "provide" | "invoke"> &
  Partial<Disposable> & { sessionLives(): true; sessionDropped(): void };

const TableRows = z.array(z.object({ match: z.string(), target: z.string().nullable() }));

export class LenderRoot extends RpcTarget {
  readonly #root: LentRoot;
  readonly #lender: Lender;
  readonly #platformNames: ReadonlySet<string>;

  constructor(root: LentRoot, lender: Lender, platformNames: ReadonlySet<string>) {
    super();
    this.#root = root;
    this.#lender = lender;
    this.#platformNames = platformNames;
  }

  whoami() {
    const { actor, provide } = this.#lender;
    return { path: "/", principal: { actor }, lends: `itx.${provide}` };
  }

  provide(
    match: ItxExpressionInput,
    target: unknown,
    options: { description?: unknown; device?: unknown } = {},
    lentFetch?: LentFetchHolder,
  ) {
    const own = `itx.${this.#lender.provide}`;
    if (canonicalItxExpressionPrefix(match) !== canonicalItxExpressionPrefix(own))
      throw codedError("FORBIDDEN", `this key lends ${own} and nothing else`);
    const refused = lendRefusal(own, this.#platformNames);
    if (refused) throw codedError("FORBIDDEN", `this key lends nothing: ${refused}`);
    if (!target || typeof target === "string" || Array.isArray(target))
      throw codedError("FORBIDDEN", `this key lends its own functions as ${own}: a live stub`);
    if (Object.keys(options).some((option) => option !== "description" && option !== "device"))
      throw codedError(
        "FORBIDDEN",
        "this key's lend takes a description and device, and no other option",
      );
    const description =
      typeof options.description === "string" ? { description: options.description } : {};
    const device = options.device === true ? { device: true as const } : {};
    return this.#nameInTheTable(own).then((mine) => {
      if (!mine)
        throw codedError(
          "FORBIDDEN",
          `this key lends nothing: ${own} is a name this mind uses already, and a lent stub never takes it`,
        );
      return this.#root.provide(
        own,
        target as ClientRpcStub,
        { ...description, ...device, onlyFromItself: true },
        lentFetch,
      );
    });
  }

  sessionLives() {
    return this.#root.sessionLives();
  }

  sessionDropped() {
    this.#root.sessionDropped();
  }

  [Symbol.dispose]() {
    this.#root[Symbol.dispose]?.();
  }

  async #nameInTheTable(own: string): Promise<boolean> {
    const rows = TableRows.parse(
      await this.#root.invoke(["itx", "builtins", "rewriteRules", ["list"]]),
    );
    return nameIsFree(own, rows);
  }
}
