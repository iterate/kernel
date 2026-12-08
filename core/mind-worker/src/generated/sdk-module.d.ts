// `iterate/browser-sdk` as one browser module, written by core/mind-worker/scripts/build.ts as
// sdk-module.js (git ignores it); this declaration lets `tsc` and knip resolve the import.
declare const sdkModule: string;
export default sdkModule;
