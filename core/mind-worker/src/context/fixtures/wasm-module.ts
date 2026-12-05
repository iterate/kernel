// wasm-module.ts — a source that imports a `.wasm` file, resolved and loaded as the mind's loader
// does it (core/lib/src/publication-check/module-resolution.ts `resolveModules`, `loaderModules`), run in workerd by
// ../module-resolution.test.ts. The source is the test's, as JSON in `SOURCE`.
import { loaderModules, resolveModules, type SourceFiles } from "iterate/publication-check";

type Env = { LOADER: WorkerLoader; SOURCE: string; COMPATIBILITY_DATE: string };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const resolved = await resolveModules(JSON.parse(env.SOURCE) as SourceFiles, {
      platform: { modules: {}, imports: {} },
      store: { get: async () => null, put: async () => {} },
      fetch: () => Promise.reject(new Error("no network in this test")),
      where: "test",
    });
    const worker = env.LOADER.get("wasm-module", async () => ({
      compatibilityDate: env.COMPATIBILITY_DATE,
      mainModule: resolved.mainModule,
      modules: loaderModules(resolved.modules),
      globalOutbound: null,
    }));
    return worker.getEntrypoint().fetch(request);
  },
};
