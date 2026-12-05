// share-live-state.ts — A SHARE'S CONTEXT HOLDS ITS SHARE AS LIVE STATE (iterate/shares `shareOf`):
// `itx.facets.get("share").liveSnapshot()` and `liveChangesSince(rev)` on a `/shares/**` context,
// and a `live-state-changed` delta of key "share" at each of its share events, so a page shows a
// share with `connectLiveState` and folds no log of its own. In RAM, as the activity stack is: a
// new incarnation starts a new epoch, and a watcher of the last one reads the seed again.
import type { StreamPage } from "iterate/api";
import { LiveState, type LiveStateSink, type StreamEvent } from "iterate/stream/processor";
import { shareOf, shareProblem, type Share } from "iterate/shares";

export const SHARE_FACET = "share";

export class ShareLiveState {
  readonly #path: string;
  readonly #sink: LiveStateSink;
  readonly #read: (afterOffset: number) => StreamPage;
  #live?: LiveState<Share | null>;

  constructor(deps: {
    path: string;
    sink: LiveStateSink;
    read: (afterOffset: number) => StreamPage;
  }) {
    this.#path = deps.path;
    this.#sink = deps.sink;
    this.#read = deps.read;
  }

  /** Undefined for a path that is no share's. */
  static at(deps: ConstructorParameters<typeof ShareLiveState>[0]): ShareLiveState | undefined {
    return shareProblem(deps.path) ? undefined : new ShareLiveState(deps);
  }

  liveSnapshot(): { rev: number; state: Share | null } {
    return (this.#live ??= new LiveState(this.#sink, SHARE_FACET, this.#fold())).snapshot();
  }

  liveChangesSince(rev: number) {
    this.liveSnapshot();
    return this.#live!.changesSince(rev);
  }

  committed(events: readonly StreamEvent[]): void {
    if (!events.some((event) => !event.ephemeral && event.type.startsWith("events.iterate.com/share/")))
      return;
    // From null, so the first change of an incarnation is a delta too: a watcher of the last one
    // holds another epoch, and reads the seed again.
    this.#live ??= new LiveState<Share | null>(this.#sink, SHARE_FACET, null);
    this.#live.set(this.#fold());
  }

  #fold(): Share | null {
    const events: StreamEvent[] = [];
    for (let after = 0; ; ) {
      const page = this.#read(after);
      events.push(...page.events);
      if (page.atHead || page.scannedThroughOffset <= after) break;
      after = page.scannedThroughOffset;
    }
    return shareOf(this.#path, events) ?? null;
  }
}
