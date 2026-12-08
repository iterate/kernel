import { sha256Hex } from "iterate/acts";
import { bareMessageIdsOf, emailForwardedKey } from "iterate/email";
import { MAIL_HOPS_HEADER, mailHopsOf, withTimeout } from "iterate/lib";
import type { AuthService, ReceivedEmail } from "iterate/workers";
import PostalMime, { type Address } from "postal-mime";
import type { MindTransport, PlatformFact } from "./http.ts";

const BODY_MAX_CHARS = 100_000;
const EMAIL_PATH = "/integrations/email";
const NOT_FORWARDABLE = "non-authenticated emails cannot be forwarded";
const FORWARDED_BEFORE =
  "not forwarded: the mail's X-Forwarded-To says it was forwarded to this address before";
const FORWARD_REQUEST_MS = 10_000;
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
  env: { AUTH: Pick<AuthService, "isMember">; MAIL_FORWARD_TO?: string },
  mind: Pick<
    MindTransport,
    "receiveEmail" | "append" | "appendOrKeep" | "emailForwardRequest" | "emailForwardClaim"
  >,
  limits: { requestMs: number; forwardAnswerMs: number; factsMs: number } = {
    requestMs: FORWARD_REQUEST_MS,
    forwardAnswerMs: FORWARD_ANSWER_MS,
    factsMs: FACTS_MS,
  },
) {
  const { received, rawPath, messageId } = await parseEmail({
    from: message.from,
    to: message.to,
    raw: message.raw,
    isMember: (address) => env.AUTH.isMember(address),
  });
  const kept = await mind.receiveEmail(received);
  const requestsUntil = Date.now() + limits.requestMs;
  // `canBeForwarded` is present at runtime on Cloudflare's message but missing from workers-types (workerd#8290).
  const { canBeForwarded } = message as ForwardableEmailMessage & { canBeForwarded?: boolean };
  const forwarding = new MailForward(
    message,
    mind,
    { rawPath, messageId, received: kept?.offset },
    canBeForwarded !== false,
  );
  try {
    const fixed = env.MAIL_FORWARD_TO
      ? fixedForward(forwarding, mind, rawPath, env.MAIL_FORWARD_TO, !kept, limits.factsMs)
      : undefined;
    const notAsked = await forwardRequests(forwarding, mind, rawPath, kept?.offset, requestsUntil);
    const answersUntil = Date.now() + limits.forwardAnswerMs;
    const refused = await raceMs(fixed, limits.forwardAnswerMs);
    await forwarding.answered(answersUntil);
    if (refused) throw refused;
    if (notAsked && kept) throw notAsked.error;
  } finally {
    forwarding.end();
    await forwarding.recorded(limits.factsMs);
  }
}

async function fixedForward(
  forwarding: MailForward,
  mind: Pick<MindTransport, "emailForwardClaim">,
  raw: string,
  to: string,
  olderMind: boolean,
  claimMs: number,
): Promise<unknown> {
  const owner = crypto.randomUUID();
  const asked = mind.emailForwardClaim({ raw, to, owner });
  let claimed: boolean;
  try {
    claimed = await withTimeout(asked, claimMs, () => `claim of forward to ${to}`);
  } catch (error) {
    // Claim may have landed before timeout/loss; release now and again if the in-flight call resolves true.
    const release = () => mind.emailForwardClaim({ raw, to, owner, release: true });
    const first = release().catch(() => {});
    void asked
      .then(
        (late) => late,
        () => false,
      )
      .then(async (late) => {
        await first;
        if (late) await release();
      })
      .catch(() => {});
    if (!olderMind) return error;
    claimed = true;
  }
  if (!claimed) return;
  const refused = await forwarding.forward(to);
  if (refused)
    await mind.emailForwardClaim({ raw, to, owner, release: true }).catch((error: unknown) =>
      console.error({
        event: "mail.forward-claim-not-released",
        namespace: "boundary",
        message: "a refused forward keeps its claim, so the next delivery does not try it again",
        raw,
        to,
        error: String(error),
      }),
    );
  return refused;
}

async function forwardRequests(
  forwarding: MailForward,
  mind: Pick<MindTransport, "emailForwardRequest">,
  raw: string,
  receivedOffset: number | undefined,
  until: number,
) {
  let afterOffset = receivedOffset;
  for (;;) {
    // Still call when timeoutMs === 0 so the mind appends `email/forward-requests-closed`.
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
    if (request.origin !== "/") {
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
  readonly #mail: { rawPath: string; messageId: string | null; received?: number };
  readonly #canBeForwarded: boolean;

  constructor(
    message: ForwardableEmailMessage,
    mind: FactsMind,
    mail: { rawPath: string; messageId: string | null; received?: number },
    canBeForwarded: boolean,
  ) {
    this.#message = message;
    this.#mind = mind;
    this.#mail = mail;
    this.#canBeForwarded = canBeForwarded;
    this.#forwardedBefore = (message.headers.get("x-forwarded-to") ?? "")
      .toLowerCase()
      .split(",")
      .map((address) => address.trim());
  }

  async forward(to: string): Promise<unknown> {
    const address = to.trim().toLowerCase();
    if (this.#sent.has(address) || this.#inFlight.has(address)) return;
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

  failed(forwardTo: string, error: string, keyed?: string): undefined {
    const payload = {
      to: this.#message.to,
      forwardTo,
      messageId: this.#message.headers.get("message-id"),
      raw: this.#mail.rawPath,
      ...(this.#mail.received !== undefined && { received: this.#mail.received }),
    };
    this.#record(
      {
        type: "events.iterate.com/email/forward-failed",
        idempotencyKey: `email/forward-failed:${this.#mail.rawPath}:${forwardTo.trim().toLowerCase()}${keyed ? `:${keyed}` : ""}`,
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
      ...(this.#mail.received !== undefined && { received: this.#mail.received }),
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

async function parseEmail(input: {
  from: string;
  to: string;
  raw: ReadableStream<Uint8Array> | ArrayBuffer;
  isMember: (address: string) => Promise<boolean>;
}): Promise<{ received: ReceivedEmail; rawPath: string; messageId: string | null }> {
  const raw = new Uint8Array(await new Response(input.raw).arrayBuffer());
  const email = await PostalMime.parse(raw);
  const messageId = bareMessageIdsOf(email.messageId)[0] ?? null;
  const messageKey = (await sha256Hex(messageId || new TextDecoder().decode(raw))).slice(0, 16);
  const recipientName = encodeURIComponent(input.to.toLowerCase())
    .replace(/%40/g, "@")
    .replace(/%2B/g, "+");
  const rawPath = `/email/${messageKey}/${recipientName}.eml`;
  const attachments = email.attachments.map((attachment, index) => {
    const filename = attachment.filename || `attachment-${index + 1}`;
    const content =
      typeof attachment.content === "string"
        ? new TextEncoder().encode(attachment.content)
        : new Uint8Array(attachment.content);
    return {
      filename,
      contentType: attachment.mimeType || "application/octet-stream",
      path: `/email/${messageKey}/${index + 1}-${filename.replace(/[^\w.-]+/g, "_")}`,
      content,
    };
  });
  const { headers, headersTruncated } = rawHeadersOf(raw);
  const replyTo = addressesOf(email.replyTo)[0];
  const from = addressesOf(email.from && [email.from])[0] ?? input.from;
  const { authentication, verified, direct } = authenticationOf(email.headers, from, input.from);
  const member = verified && (await input.isMember(from));
  const hops = verified
    ? mailHopsOf(
        email.headers.find((header) => header.key === MAIL_HOPS_HEADER.toLowerCase())?.value,
      )
    : null;
  const mail = {
    messageId,
    from,
    ...(replyTo && replyTo !== from && { replyTo }),
    to: addressesOf(email.to),
    cc: addressesOf(email.cc),
    subject: email.subject || "",
    text: email.text ? cutBody(email.text) : null,
    html: email.html ? cutBody(email.html) : null,
    inReplyTo: bareMessageIdsOf(email.inReplyTo)[0] ?? null,
    references: bareMessageIdsOf(email.references),
    attachments: attachments.map(({ filename, contentType, path, content }) => ({
      filename,
      contentType,
      size: content.byteLength,
      path,
    })),
    envelope: { from: input.from, to: input.to },
    raw: { path: rawPath, contentType: "message/rfc822", size: raw.byteLength },
    headers,
    headersTruncated,
    sender: { verified, member, direct },
    automated: isAutomated(email.headers, input.from),
    authentication,
    mind: hops ? { hops } : null,
  };
  const received: ReceivedEmail = {
    events: [
      {
        type: "events.iterate.com/email/received",
        idempotencyKey: `email/received:${messageKey}:${input.to.toLowerCase()}`,
        payload: mail,
      },
    ],
    files: [
      { path: rawPath, contentType: "message/rfc822", size: raw.byteLength, data: streamOf(raw) },
      ...attachments.map(({ path, contentType, content }) => ({
        path,
        contentType,
        size: content.byteLength,
        data: streamOf(content),
      })),
    ],
  };
  return { received, rawPath, messageId };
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

function addressesOf(list: Address[] | undefined) {
  return (list || []).flatMap((entry) =>
    (entry.group || [entry]).map((mailbox) => mailbox.address),
  );
}

function cutBody(body: string) {
  return body.length > BODY_MAX_CHARS ? `${body.slice(0, BODY_MAX_CHARS)}\n[truncated]` : body;
}

const HEADERS_MAX_CHARS = 256 * 1024;

function rawHeadersOf(raw: Uint8Array) {
  const fields: { name: string; value: string }[] = [];
  const parts = new TextDecoder().decode(raw.subarray(0, headerSectionEnd(raw))).split(/(\r?\n)/);
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index]!;
    const field = fields.at(-1);
    if (field && /^[ \t]/.test(line)) field.value += parts[index - 1]! + line;
    else if (line) {
      const colon = line.indexOf(":");
      fields.push(
        colon < 0
          ? { name: line, value: "" }
          : { name: line.slice(0, colon).replace(/[ \t]+$/, ""), value: line.slice(colon + 1) },
      );
    }
  }
  const headers: typeof fields = [];
  let chars = 1;
  for (const field of fields) {
    chars += JSON.stringify(field).length + 1;
    if (chars > HEADERS_MAX_CHARS) break;
    headers.push(field);
  }
  return { headers, headersTruncated: headers.length < fields.length };
}

function headerSectionEnd(raw: Uint8Array) {
  if (raw[0] === 0x0a || (raw[0] === 0x0d && raw[1] === 0x0a)) return 0;
  for (let lf = raw.indexOf(0x0a); lf >= 0; lf = raw.indexOf(0x0a, lf + 1)) {
    const next = raw[lf + 1] === 0x0d ? lf + 2 : lf + 1;
    if (raw[next] === 0x0a) return raw[lf - 1] === 0x0d ? lf - 1 : lf;
  }
  return raw.length;
}

type Header = { key: string; value: string };

// A sender can forge an `mx.cloudflare.net` header, so require EVERY matching record to prove From.
function authenticationOf(headers: Header[], from: string, envelopeFrom: string) {
  const fromDomain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  const envelopeDomain = envelopeFrom.slice(envelopeFrom.lastIndexOf("@") + 1).toLowerCase();
  const records = headers
    .filter((header) => header.key === "authentication-results")
    .map((header) =>
      header.value
        .replace(/"[^"\\;]*"/g, "")
        .replace(/\([^();]*\)/g, " ")
        .split(";"),
    )
    .filter(([authservId]) => /^\s*mx\.cloudflare\.net(?:\s+\d+)?\s*$/i.test(authservId!))
    .map(([, ...results]) => (/["\\()]/.test(results.join(";")) ? [] : results))
    .map((results) =>
      results.flatMap((result) => {
        const [verdict, ...properties] = result.trim().toLowerCase().split(/\s+/);
        const [method, value] = verdict!.split("=");
        if (!method || !value) return [];
        return [
          { method, value, properties: Object.fromEntries(properties.map((p) => p.split("="))) },
        ];
      }),
    );
  const aligned = (domain: string | undefined) =>
    !!domain &&
    (domain === fromDomain ||
      domain.endsWith(`.${fromDomain}`) ||
      fromDomain.endsWith(`.${domain}`));
  const proves = (record: (typeof records)[number]) => {
    const dmarc = record.filter((result) => result.method === "dmarc");
    if (dmarc.length > 1 || dmarc[0]?.value === "fail") return false;
    return record.some(
      (result) =>
        result.value === "pass" &&
        ((result.method === "dmarc" && aligned(result.properties["header.from"] || fromDomain)) ||
          (result.method === "dkim" && aligned(result.properties["header.d"]))),
    );
  };
  const isDirect = (record: (typeof records)[number]) => {
    const spf = record.filter(
      (result) => result.method === "spf" && result.properties["smtp.mailfrom"] !== undefined,
    );
    return spf.length === 1 && spf[0]!.value === "pass" && aligned(envelopeDomain);
  };
  const verdictOf = (method: string) => {
    const verdicts = (records[0] ?? []).filter((result) => result.method === method);
    return verdicts.some((result) => result.value === "pass")
      ? "pass"
      : (verdicts[0]?.value ?? null);
  };
  return {
    authentication: { spf: verdictOf("spf"), dkim: verdictOf("dkim"), dmarc: verdictOf("dmarc") },
    verified: !!fromDomain && records.length > 0 && records.every(proves),
    direct: !!fromDomain && records.length > 0 && records.every(isDirect),
  };
}

function isAutomated(headers: Header[], envelopeFrom: string) {
  const valueOf = (key: string) =>
    headers
      .find((header) => header.key === key)
      ?.value.trim()
      .toLowerCase();
  const autoSubmitted = valueOf("auto-submitted");
  return (
    (!!autoSubmitted && autoSubmitted !== "no") ||
    ["bulk", "list", "junk"].includes(valueOf("precedence") ?? "") ||
    !!valueOf("content-type")?.startsWith("multipart/report") ||
    ["", "<>"].includes(envelopeFrom.trim()) ||
    [envelopeFrom, valueOf("from") ?? ""].some((address) =>
      /\b(mailer-daemon|postmaster)@/i.test(address),
    )
  );
}
