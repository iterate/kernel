// `iterate/client` as one browser module, written by core/mind-worker/scripts/build.ts as
// client-module.js (git ignores it); this declaration lets `tsc` and knip resolve the import.
declare const clientModule: string;
export default clientModule;
