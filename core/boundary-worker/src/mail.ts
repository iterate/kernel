import { sha256Hex } from "iterate/acts";
import { bareMessageIdsOf, emailForwardedKey } from "iterate/email";
import type { MindTransport, PlatformFact } from "./http.ts";

const EMAIL_PATH = "/integrations/email";
const NOT_FORWARDABLE = "non-authenticated emails cannot be forwarded";
const FORWARDED_BEFORE =
  "not forwarded: the mail's X-Forwarded-To says it was forwarded to this address before";
const FORWARD_REQUEST_MS = 25_000;
const FORWARD_ANSWER_MS = 20_000;
const FACTS_MS = 5_000;

async function raceMs<T>(promise: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!promise) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function receivedMail(
  message: ForwardableEmailMessage,
  env: { MAIL_FORWARD_TO?: string },
  mind: Pick<MindTransport, "arriveEmail" | "emailForwardRequest" | "append" | "appendOrKeep">,
  limits: { requestMs: number; forwardAnswerMs: number; factsMs: number } = {
    requestMs: FORWARD_REQUEST_MS,
    forwardAnswerMs: FORWARD_ANSWER_MS,
    factsMs: FACTS_MS,
  },
) {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const messageId = bareMessageIdsOf(message.headers.get("message-id") ?? undefined)[0] ?? null;
  const hash = (await sha256Hex(messageId || raw)).slice(0, 16);
  const recipient = encodeURIComponent(message.to.toLowerCase())
    .replace(/%40/g, "@")
    .replace(/%2B/g, "+");
  const key = `email/${hash}/${recipient}.eml`;
  const rawPath = `/${key}`;
  const arrived = await mind.arriveEmail({
    key,
    from: message.from,
    to: message.to,
    size: raw.byteLength,
    messageId,
    data: streamOf(raw),
  });
  const requestsUntil = Date.now() + limits.requestMs;
  const { canBeForwarded } = message as ForwardableEmailMessage & { canBeForwarded?: boolean };
  const forwarding = new MailForward(
    message,
    mind,
    { rawPath, messageId },
    canBeForwarded !== false,
    arrived.alreadyForwarded,
  );
  const standing = [...arrived.forwardTo, env.MAIL_FORWARD_TO]
    .map((candidate) => candidate?.trim())
    .filter((candidate): candidate is string => Boolean(candidate));
  try {
    const fixed =
      standing.length > 0 ? Promise.all(standing.map((to) => forwarding.forward(to))) : undefined;
    const notAsked = await forwardRequests(forwarding, mind, rawPath, arrived.offset, requestsUntil);
    const answersUntil = Date.now() + limits.forwardAnswerMs;
    const settled = await raceMs(fixed, limits.forwardAnswerMs);
    await forwarding.answered(answersUntil);
    const refused = settled?.find((error) => error !== undefined);
    if (refused) throw refused;
    if (notAsked && arrived.offset !== undefined) throw notAsked.error;
  } finally {
    forwarding.end();
    await forwarding.recorded(limits.factsMs);
  }
}

async function forwardRequests(
  forwarding: MailForward,
  mind: Pick<MindTransport, "emailForwardRequest">,
  raw: string,
  arrivedOffset: number | undefined,
  until: number,
) {
  let afterOffset = arrivedOffset;
  for (;;) {
    const timeoutMs = Math.max(0, until - Date.now());
    let request: Awaited<ReturnType<MindTransport["emailForwardRequest"]>>;
    try {
      request = await mind.emailForwardRequest({ raw, afterOffset, timeoutMs });
    } catch (error) {
      if (timeoutMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(500, timeoutMs)));
        continue;
      }
      console.error({
        event: "mail.forward-requests-not-read",
        namespace: "boundary",
        message: "the mind could not be asked for its requests to forward a mail",
        raw,
        error: String(error),
      });
      return { error };
    }
    if (!request) return;
    afterOffset = request.offset;
    const to = typeof request.to === "string" ? request.to.trim() : "";
    if (!to) continue;
    if (!request.byConfig && request.origin !== "/") {
      forwarding.failed(
        to,
        `not forwarded: only the mind's config, at /, asks for a forward, and ${request.origin} asked`,
        `request-${request.offset}`,
      );
      continue;
    }
    void forwarding.forward(to);
  }
}

class MailForward {
  #live = true;
  readonly #sent = new Set<string>();
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #unanswered = new Set<string>();
  readonly #facts = new Set<PendingFact>();
  readonly #forwardedBefore: string[];
  readonly #message: ForwardableEmailMessage;
  readonly #mind: FactsMind;
  readonly #mail: { rawPath: string; messageId: string | null };
  readonly #canBeForwarded: boolean;

  constructor(
    message: ForwardableEmailMessage,
    mind: FactsMind,
    mail: { rawPath: string; messageId: string | null },
    canBeForwarded: boolean,
    alreadyForwarded: readonly string[] = [],
  ) {
    this.#message = message;
    this.#mind = mind;
    this.#mail = mail;
    this.#canBeForwarded = canBeForwarded;
    for (const address of alreadyForwarded) {
      const normalized = address.trim().toLowerCase();
      if (normalized) this.#sent.add(normalized);
    }
    this.#forwardedBefore = (message.headers.get("x-forwarded-to") ?? "")
      .toLowerCase()
      .split(",")
      .map((address) => address.trim());
  }

  async forward(to: string): Promise<unknown> {
    const address = to.trim().toLowerCase();
    if (!address || this.#sent.has(address) || this.#inFlight.has(address)) return;
    if (!this.#canBeForwarded)
      return this.failed(
        to,
        "not forwarded: Cloudflare forwards no mail whose sender it did not prove",
      );
    if (this.#forwardedBefore.includes(address)) return this.failed(to, FORWARDED_BEFORE);
    if (!this.#live)
      return this.failed(
        to,
        "not forwarded: the mail's delivery has ended, and with it the message to forward",
      );
    const answer = (async () => this.#message.forward(to))();
    this.#inFlight.set(
      address,
      answer.catch(() => {}),
    );
    try {
      await answer;
    } catch (error) {
      const words = String(error);
      if (!this.#unanswered.has(address)) this.failed(to, words);
      return words.includes(NOT_FORWARDABLE) ? undefined : error;
    } finally {
      this.#inFlight.delete(address);
    }
    this.#sent.add(address);
    if (this.#unanswered.has(address)) return;
    this.#recordForwarded(to);
  }

  async answered(deadline: number) {
    await raceMs(Promise.all(this.#inFlight.values()), Math.max(0, deadline - Date.now()));
    for (const [address] of this.#inFlight) {
      this.#unanswered.add(address);
      this.#recordForwarded(address, { answered: false });
    }
  }

  failed(forwardTo: string, error: string, keySuffix?: string): undefined {
    const payload = {
      to: this.#message.to,
      forwardTo,
      messageId: this.#mail.messageId,
      raw: this.#mail.rawPath,
    };
    this.#record(
      {
        type: "events.iterate.com/email/forward-failed",
        idempotencyKey: `email/forward-failed:${this.#mail.rawPath}:${keySuffix ?? forwardTo.trim().toLowerCase()}`,
        payload: { ...payload, error },
      },
      {
        event: "mail.forward-failed-not-recorded",
        message: "a forward failed, and the mind did not take the fact that says so",
        ...payload,
        error,
      },
    );
  }

  #recordForwarded(to: string, unanswered?: { answered: false }) {
    const payload = {
      to,
      raw: this.#mail.rawPath,
      messageId: this.#mail.messageId,
      ...unanswered,
    };
    this.#record(
      {
        type: "events.iterate.com/email/forwarded",
        idempotencyKey: emailForwardedKey(this.#mail.rawPath, to),
        payload,
      },
      {
        event: "mail.forwarded-not-recorded",
        message: "a mail was forwarded, and the mind did not take the fact that says so",
        ...payload,
      },
    );
  }

  #record(
    fact: PlatformFact,
    notRecorded: { event: string; message: string; [field: string]: unknown },
  ) {
    const pending: PendingFact = {
      landed: Promise.resolve()
        .then(() => appendFact(this.#mind, fact))
        .then(
          () => void this.#facts.delete(pending),
          (appendError: unknown) => pending.notRecorded(String(appendError)),
        ),
      notRecorded: (appendError) => {
        if (!this.#facts.delete(pending)) return;
        console.error({ ...notRecorded, namespace: "boundary", appendError });
      },
    };
    this.#facts.add(pending);
  }

  async recorded(ms: number) {
    const until = Date.now() + ms;
    while (this.#facts.size > 0 && Date.now() < until)
      await raceMs(
        Promise.all([...this.#facts].map((pending) => pending.landed)),
        until - Date.now(),
      );
    for (const pending of [...this.#facts])
      pending.notRecorded(`the mind did not answer within ${ms} ms`);
  }

  end() {
    this.#live = false;
  }
}

type PendingFact = { landed: Promise<void>; notRecorded(appendError: string): void };
type FactsMind = Pick<MindTransport, "append" | "appendOrKeep">;

function appendFact(mind: FactsMind, fact: PlatformFact) {
  return mind.appendOrKeep ? mind.appendOrKeep(EMAIL_PATH, fact) : mind.append(EMAIL_PATH, [fact]);
}

// 1 MiB chunks: over capnweb each chunk is one base64 WebSocket message (32 MiB limit).
function streamOf(bytes: Uint8Array) {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, (at += 1 << 20)));
    },
  });
}
