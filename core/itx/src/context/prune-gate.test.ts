import { expect, test } from "vitest";
import { refusePruneBy } from "./built-ins.ts";

const FORBIDDEN = expect.objectContaining({
  code: "FORBIDDEN",
  message: expect.stringContaining("/mcp/runs/jo"),
});

test("a script and other loaded code are refused pruneSettledRuns, at whatever context the call arrives and whoever it runs for", () => {
  // a script's own call (itx.run, an MCP run), and one that crossed a `cd` on the way
  expect(() => refusePruneBy({ app: true }, "/mcp/runs/jo")).toThrow(FORBIDDEN);
  expect(() => refusePruneBy({ app: true, path: "/" } as never, "/mcp/runs/jo")).toThrow(
    FORBIDDEN,
  );
});

test("a stored row's target is refused pruneSettledRuns: a script may have written the row", () => {
  expect(() => refusePruneBy({ runsRow: true }, "/mcp/runs/jo")).toThrow(FORBIDDEN);
  expect(() => refusePruneBy({ app: true, config: true, runsRow: true }, "/mcp/runs/jo")).toThrow(
    FORBIDDEN,
  );
});

test("a member's own session, the mind's published config and the platform's own code may prune", () => {
  expect(() => refusePruneBy({}, "/")).not.toThrow();
  expect(() => refusePruneBy({ app: true, config: true }, "/")).not.toThrow();
});
