// loaded-modules.ts — loads the modules that a test resolved (JSON in `RESOLVED`, the answer of
// core/lib/src/publication-check/module-resolution.ts `resolveModules`), with no platform host around them, and hands it the
// request: run in workerd by ../module-resolution.test.ts.
import { loaderModules, type ModuleMap } from "iterate/publication-check";

type Env = { LOADER: WorkerLoader; RESOLVED: string; COMPATIBILITY_DATE: string };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { mainModule, modules } = JSON.parse(env.RESOLVED) as {
      mainModule: string;
      modules: ModuleMap;
    };
    const worker = env.LOADER.get("loaded-modules", async () => ({
      compatibilityDate: env.COMPATIBILITY_DATE,
      mainModule,
      modules: loaderModules(modules),
      globalOutbound: null,
    }));
    return worker.getEntrypoint().fetch(request);
  },
};
