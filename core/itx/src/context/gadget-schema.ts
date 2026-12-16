// Storage schema for pre-cutover gadget logs. Only event headers are ours to
// rename. In particular, paths in payloads, stamps, keys and sources are opaque.
export const gadgetContext = (path: string) =>
  path !== "/gadgets/live" && /^\/gadgets\/(?:live\/)?[A-Za-z0-9_][\w.-]*$/.test(path);

export const retiredFacet = (path: string, name: string) =>
  name === "device" && gadgetContext(path);

const renamed = new Map([
  ["events.iterate.com/devices/lend-connected", "events.iterate.com/gadgets/lend-connected"],
  ["events.iterate.com/devices/lend-ended", "events.iterate.com/gadgets/lend-ended"],
]);

// Freeze the known schema. A third-party event called device/<something>
// does not become an event of the gadget processor by sharing a prefix.
for (const action of `
  connected disconnected configured config-applied unpaired identified identify-requested
  presence-changed battery-changed contact-changed health-reported telemetry-reported ping-measured
  button-press-requested button-pressed light-change-requested light-updated
  screen-change-requested screen-updated audio-configured audio-change-requested
  ota-requested ota-progressed ota-failed ota-cancelled ota-finished action-failed prompt-changed
  wake-model-installed wake-model-loaded wake-model-saved wakeword-change-requested wakeword-configured
  call-answered call-ringing call-missed monitor-joined monitor-left
  act-ended act-started app-focused control-configured input-submitted input-withdrawn key-pressed
  live-watch-ended live-watch-started mouse-moved mouse-pressed scrolled spell-requested spell-settled
  window-read photo-added photo-converted reading-received recording-received
`
  .trim()
  .split(/\s+/))
  renamed.set("device/" + action, "gadget/" + action);

const legacy = new Map([...renamed].map(([old, current]) => [current, old]));
export const gadgetEventType = (type: string) => renamed.get(type) ?? type;

// Filter at the SQL boundary so pagination and scan budgets cover both
// generations of stored data. Old names are never valid public selectors.
export function storageTypes(types: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (const type of types) {
    if (renamed.has(type)) continue;
    result.push(type);
    const old = legacy.get(type);
    if (old) result.push(old);
  }
  return result;
}

export function migrateSummary(
  path: string,
  summary: { eventTypes: Record<string, number>; recentTypes: string[] },
) {
  if (!gadgetContext(path)) return;
  for (const [type, count] of Object.entries(summary.eventTypes)) {
    const current = renamed.get(type);
    if (!current) continue;
    summary.eventTypes[current] = (summary.eventTypes[current] || 0) + count;
    delete summary.eventTypes[type];
  }
  summary.recentTypes = summary.recentTypes.map(gadgetEventType);
}
