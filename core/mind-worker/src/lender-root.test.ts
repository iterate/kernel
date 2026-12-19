import { expect, test, vi } from "vitest";
import { LenderRoot } from "./lender-root.ts";

test("scoped keys can offer only Mac gadgets and only with an authenticated approver", async () => {
  const provide = vi.fn();
  const root = { provide, invoke: async () => [] };
  const scoped = (approvedBy?: string) => new LenderRoot(
    root as never, { actor: "bridge", key: "key:bridge", provide: "bridge", approvedBy }, new Set(),
  );
  const key = scoped("member");
  expect(() => scoped().provide("itx.bridge", {}, { gadget: "mac" })).toThrow(/cannot register/);
  expect(() => key.provide("itx.bridge", {}, { gadget: "cli" })).toThrow(/cannot register/);
  expect(() => key.provide("itx.other", {}, { gadget: "mac" })).toThrow(/nothing else/);
  expect(() => key.provide("itx.bridge", {}, { gadget: "mac", approvedBy: "other" } as never)).toThrow(/only describe/);
  const presentation = { title: "Mac", icon: "💻", room: "/agents/main" };
  expect(() => scoped().provide("itx.bridge", {}, { presentation })).toThrow(/gadget kind/);
  expect(() => key.provide("itx.bridge", {}, { gadget: "mac", presentation: { room: "../other" } }))
    .toThrow(/absolute presentation room/);
  expect(provide).not.toHaveBeenCalled();
  await key.provide("itx.bridge", {}, { gadget: "mac" });
  expect(provide).toHaveBeenCalledWith("itx.bridge", {}, { gadget: "mac", onlyFromItself: true }, undefined);
  await key.provide("itx.bridge", {}, { gadget: "mac", presentation });
  expect(provide).toHaveBeenCalledWith("itx.bridge", {}, { gadget: "mac", presentation, onlyFromItself: true }, undefined);
  await scoped().provide("itx.bridge", {});
  expect(provide).toHaveBeenCalledTimes(3);
});
