import { RpcTarget } from "capnweb";
import {
  type ClientRpcStub,
  type IterateContextRpcTarget,
  type LentFetchHolder,
  lendRefusal,
  nameIsFree,
} from "core-itx";
import { canonicalItxExpressionPrefix, type ItxExpressionInput } from "iterate/expression";
import { codedError, gadgetPresentation } from "iterate/lib";
import type { Lender } from "iterate/principal";
import * as v from "valibot";

type LentRoot = Pick<IterateContextRpcTarget, "provide" | "invoke"> &
  Partial<Disposable> & { sessionLives(lifetime?: { dup(): Disposable }): true | "watching"; sessionDropped(): void };

const TableRows = v.array(v.object({ match: v.string(), target: v.nullable(v.string()) }));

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
    options: { description?: unknown; typescript?: unknown; gadget?: unknown; presentation?: unknown } = {},
    lentFetch?: LentFetchHolder,
  ) {
    const own = `itx.${this.#lender.provide}`;
    if (canonicalItxExpressionPrefix(match) !== canonicalItxExpressionPrefix(own))
      throw codedError("FORBIDDEN", `this key lends ${own} and nothing else`);
    const refused = lendRefusal(own, this.#platformNames);
    if (refused) throw codedError("FORBIDDEN", `this key lends nothing: ${refused}`);
    if (!target || typeof target === "string" || Array.isArray(target))
      throw codedError("FORBIDDEN", `this key lends its own functions as ${own}: a live stub`);
    if (Object.keys(options).some((option) => !["description", "typescript", "gadget", "presentation"].includes(option)))
      throw codedError("FORBIDDEN", "a scoped key may only describe its own lend");
    // Scoped keys may register only the member-approved Mac bridge surface.
    if (options.gadget !== undefined && (options.gadget !== "mac" || !this.#lender.approvedBy))
      throw codedError("FORBIDDEN", "this key cannot register that gadget");
    const presentation = gadgetPresentation(options.presentation, options.gadget);
    const description = typeof options.description === "string" ? { description: options.description } : {};
    return this.#nameInTheTable(own).then((mine) => {
      if (!mine)
        throw codedError(
          "FORBIDDEN",
          `this key lends nothing: ${own} is a name this mind uses already, and a lent stub never takes it`,
        );
      return this.#root.provide(
        own,
        target as ClientRpcStub,
        {
          ...description,
          ...(typeof options.typescript === "string" && { typescript: options.typescript }),
          ...(typeof options.gadget === "string" && { gadget: options.gadget }),
          ...(presentation && { presentation }),
          onlyFromItself: true,
        },
        lentFetch,
      );
    });
  }

  sessionLives(lifetime?: { dup(): Disposable }) {
    return this.#root.sessionLives(lifetime);
  }

  sessionDropped() {
    this.#root.sessionDropped();
  }

  [Symbol.dispose]() {
    this.#root[Symbol.dispose]?.();
  }

  async #nameInTheTable(own: string): Promise<boolean> {
    const rows = v.parse(TableRows, await this.#root.invoke(["itx", "builtins", "rewriteRules", ["list"]]));
    return nameIsFree(own, rows);
  }
}
