import { expect, test } from "vitest";
import { enteredThroughPlatform, resolveModules } from "iterate/publication-check";
import platform from "../generated/platform-modules.js";

async function worker(code: string) {
  const resolved = await resolveModules({ "worker.js": code }, {
    where: "worker size", mainModule: "worker.js", platform,
    store: { get: async () => null, put: async () => {} },
    fetch: async () => { throw new Error("No external dependency expected"); },
  });
  const source = Object.values(resolved.modules).join("");
  const entered = enteredThroughPlatform(resolved, platform);
  return { source, bytes: new TextEncoder().encode(source).length,
    loaded: Object.values(entered.modules).join("") };
}

test("all worker utilities fit in 10 kB and the host needs no transport or schema library", async () => {
  for (const source of [
    'import * as api from "iterate/worker"; export default api;',
    'import { callerPath as path, onBehalfOf, itxScope, proofsFromCaller, redactCredential } from "iterate/sdk"; export { path, onBehalfOf, itxScope, proofsFromCaller, redactCredential };',
  ]) {
    const module = await worker(source);
    expect(module.bytes).toBeLessThan(10_000);
    expect(module.loaded).not.toMatch(/newWebSocketRpcSession|newWorkersRpcResponse|ZodError|valibot|ProcessorEngine/);
  }
});

test("feature and namespace imports keep the full SDK exports", async () => {
  for (const source of [
    'import { auth, callerPath } from "iterate/sdk"; export { auth, callerPath };',
    'import * as sdk from "iterate/sdk"; export default sdk;',
    'export { StreamProcessorTarget } from "iterate/sdk";',
  ]) {
    const { source: resolved } = await worker(source);
    expect(resolved).toContain("StreamProcessorTarget");
    expect(resolved).toContain("serveAppDescription");
    expect(resolved).not.toContain("newWebSocketRpcSession");
  }
});
