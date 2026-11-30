import { expect, test } from "vitest";
import { probedConfig } from "./publication.ts";

test("probedConfig computes module identities sequentially and yields to the event loop between modules", async () => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": "export default class {}",
  };
  for (let i = 0; i < 6; i++) files[`config/mod-${i}.ts`] = `export const n = ${i};`;

  let inFlight = 0;
  let maxInFlight = 0;
  const order: string[] = [];

  const timerRan = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(order.length < 7), 0);
  });

  await probedConfig(files, {
    identityOf: async (_files, mainModule) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(mainModule);
      inFlight--;
      return `id:${mainModule}`;
    },
    probe: async () => ({
      configEntrypoint: true,
      constructError: null,
      classes: {},
      missing: [],
    }),
    keepModules: async () => {},
  });

  expect(maxInFlight).toBe(1);
  expect(await timerRan).toBe(true);
  expect(order.at(-1)).toBe("config/worker.ts");
});
