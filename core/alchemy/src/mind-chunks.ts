/** The mind Worker's Rolldown output. The SDK's platform modules (a 1 MB string that changes only
 *  with the SDK, core/mind-worker/scripts/build.ts) are a chunk of their own: in the entry chunk,
 *  any edit to the mind Worker rewrote them, and a kernel deploy changed 87% of the Worker's bytes;
 *  on their own, 54%. Gzip and what loads at startup grow by 0.1% (measured 6 Dec 2026, task
 *  measure-vite-plugin-cloudflare-chunks-gain-for-our-workers-on-a). */
export const PLATFORM_MODULES_CHUNK = /[\\/]mind-worker[\\/]src[\\/]generated[\\/]platform-modules\.js$/;

export const mindWorkerOutput = {
  codeSplitting: {
    groups: [{ name: "platform-modules", test: PLATFORM_MODULES_CHUNK }],
  },
};
