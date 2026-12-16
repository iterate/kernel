import { expect, test } from "vitest";
import { earlierDeployOf } from "./deploy.ts";

const accountId = "a".repeat(32);
const domain = "example.com";
const stageName = "example-com";

test("a missing state store cannot turn a surviving Worker into a fresh mind", async () => {
  const discover = (present?: string) =>
    earlierDeployOf(
      async (method, path) => {
        expect(method).toBe("GET");
        const found = present && path.endsWith("-" + present + "/settings");
        return { status: found ? 200 : 404, result: {}, total: 0, error: "" };
      },
      accountId,
      stageName,
      { domain, uses: [] },
      "",
    );
  expect(await discover()).toBeUndefined();
  for (const worker of ["mind", "auth", "secrets", "telemetry"])
    await expect(discover(worker)).rejects.toThrow(/no state store/);
  expect(await discover("state")).toEqual({ leftover: "iterate-example-com-state" });
});
