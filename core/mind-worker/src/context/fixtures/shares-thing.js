// shares-thing.js — the repo /repos/things of ../shares.test.ts: a share's thing (`default`), one
// that only a member's signed share opens (`Signed`), and the room's facet (`Room`).
import { RpcTarget } from "cloudflare:workers";
import { itxScope } from "./sdk.js";

class Shared extends RpcTarget {
  #caps;
  #opened;
  constructor(caps, opened) {
    super();
    this.#caps = caps;
    this.#opened = opened;
  }
  told() {
    const { args, person, share } = this.#opened;
    return { args, person, share, asker: this.#caps.onBehalfOf() ?? null };
  }
  async append(text) {
    using itx = itxScope(this.#opened.itx);
    await itx.cd(this.#opened.args.path).append({ type: "demo/shared", payload: { text } });
  }
  async wholeByMind(text) {
    using itx = this.#caps.getItx();
    return await itx.cd(this.#opened.args.path).facets.get("room").whole(text);
  }
  async wholeBySession(text) {
    using itx = itxScope(this.#opened.itx);
    return await itx.cd(this.#opened.args.path).facets.get("room").whole(text);
  }
  async sayBySession(text) {
    using itx = itxScope(this.#opened.itx);
    return await itx.cd(this.#opened.args.path).facets.get("room").say(text);
  }
  // a share of its own, made by the person through the session's handle
  async shareBySession(path, payload) {
    using itx = itxScope(this.#opened.itx);
    await itx.cd(path).append({ type: "events.iterate.com/share/created", payload });
  }
  // the holder's own end of the share, through the session's handle
  async endBySession() {
    using itx = itxScope(this.#opened.itx);
    await itx.cd(this.#opened.share).append({ type: "events.iterate.com/share/ended", payload: {} });
  }
  // the same, by a facet's person method that the session's handle calls
  async shareThroughFacet(path, payload) {
    using itx = itxScope(this.#opened.itx);
    await itx.cd(this.#opened.args.path).facets.get("room").share(path, payload);
  }
}

export default (caps) => ({
  open(opened) {
    return new Shared(caps, opened);
  },
});

export const Signed = Object.assign(
  (caps) => ({
    open(opened) {
      return new Shared(caps, opened);
    },
  }),
  { signedBy: "member" },
);

export const Room = ({ getItx }) => ({
  hello: () => "hi",
  async whole(text) {
    using itx = getItx();
    await itx.append({ type: "demo/whole", payload: { text } });
    return "the whole state";
  },
  forPerson(asked) {
    return {
      async say(text) {
        using itx = getItx();
        await itx.append({ type: "demo/said", payload: { text } });
        return asked;
      },
      async share(path, payload) {
        using itx = getItx();
        await itx.cd(path).append({ type: "events.iterate.com/share/created", payload });
      },
    };
  },
});
