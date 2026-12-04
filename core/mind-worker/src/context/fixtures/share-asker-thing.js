// share-asker-thing.js — the loaded code of ../share-asker.test.ts: a share's thing (`default`),
// and the facet of the room (`Room`). The test and the deployed proof read it as text.
import { RpcTarget } from "cloudflare:workers";
import { itxScope, onBehalfOf as ofTheCall } from "./sdk.js";

// the module's, so it says that every session ran in one isolate
let opened = 0;

class Nested extends RpcTarget {
  #shared;
  constructor(shared) {
    super();
    this.#shared = shared;
  }
  append(text) {
    return this.#shared.append(text);
  }
  told() {
    return this.#shared.told();
  }
}

class Shared extends RpcTarget {
  #caps;
  #session;
  #number;
  constructor(caps, session, number) {
    super();
    this.#caps = caps;
    this.#session = session;
    this.#number = number;
  }
  told() {
    return {
      asker: this.#caps.onBehalfOf() ?? null,
      ofTheCall: ofTheCall() ?? null,
      session: this.#number,
      opened,
    };
  }
  async append(text) {
    using itx = itxScope(this.#session);
    await itx.append({ type: "demo/shared", payload: { text } });
  }
  nested() {
    return new Nested(this);
  }
  later(callback, ms) {
    const kept = callback.dup();
    const askedAt = Date.now();
    setTimeout(async () => {
      using itx = itxScope(this.#session);
      await itx.append({
        type: "demo/shared",
        payload: { text: "before the callback" },
      });
      await kept({ ...this.told(), afterMs: Date.now() - askedAt });
      kept[Symbol.dispose]();
    }, ms);
  }
  async appendByMind(text) {
    using itx = this.#caps.getItx();
    await itx.append({ type: "demo/by-mind", payload: { text } });
  }
  async wholeByMind(text) {
    using itx = this.#caps.getItx();
    return await itx.facets.get("room").whole(text);
  }
  async wholeBySession(text) {
    using itx = itxScope(this.#session);
    return await itx.facets.get("room").whole(text);
  }
  async sayBySession(text) {
    using itx = itxScope(this.#session);
    return await itx.facets.get("room").say(text);
  }
}

export default (caps) => ({
  open({ itx }) {
    return new Shared(caps, itx, ++opened);
  },
});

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
        await itx.append({ type: "demo/said", payload: { text, asked } });
        return asked;
      },
    };
  },
});
