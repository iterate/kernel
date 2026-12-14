import { RpcTarget } from "cloudflare:workers";
import * as v from "valibot";
import { unavailableError } from "core-itx";
import { codedError, mindNamesOf } from "iterate/lib";
import { httpFailureKind } from "iterate/platform-retry";
import type { ItxAiGateway, ItxMarkdownDocument, ItxWebSearchAnswer } from "iterate/api";
import { decodeBase64, readStreamUpTo } from "./bytes.ts";

const TO_MARKDOWN_MAX_BYTES = 10 * 1024 * 1024;
const ANSWER_MAX_BYTES = 10 * 1024 * 1024;

type ModelCaller = { mindSlug?: string; path: string };

type GatewayMetadata = NonNullable<GatewayOptions["metadata"]>;

function stampedMetadata(given: GatewayMetadata | undefined, who: ModelCaller): GatewayMetadata {
  const mind = mindNamesOf({ mindSlug: who.mindSlug });
  return { ...mind, streamPath: who.path, ...given, ...mind };
}

export class ItxAi extends RpcTarget {
  readonly #ai: Ai;
  readonly #who: ModelCaller;
  constructor(ai: Ai, who: ModelCaller) {
    super();
    this.#ai = ai;
    this.#who = who;
  }

  run(model: string, inputs: Record<string, unknown>, given?: AiOptions): Promise<unknown> {
    const options = given?.gateway
      ? {
          ...given,
          gateway: {
            ...given.gateway,
            metadata: stampedMetadata(given.gateway.metadata, this.#who),
          },
        }
      : given;
    return this.#ai.run(model, inputs, options);
  }

  models(params?: AiModelsSearchParams): Promise<AiModelsSearchObject[]> {
    return this.#ai.models(params);
  }

  toMarkdown(): ItxToMarkdown;
  toMarkdown(files: ItxMarkdownDocument[], options?: ConversionRequestOptions): Promise<ConversionResponse[]>;
  toMarkdown(files: ItxMarkdownDocument, options?: ConversionRequestOptions): Promise<ConversionResponse>;
  toMarkdown(
    files?: ItxMarkdownDocument | ItxMarkdownDocument[],
    options?: ConversionRequestOptions,
  ): ItxToMarkdown | Promise<ConversionResponse | ConversionResponse[]> {
    const service = new ItxToMarkdown(this.#ai);
    return files ? service.transform(files, options) : service;
  }

  gateway(gatewayId: string): ItxAiGatewayTarget {
    return new ItxAiGatewayTarget(this.#ai.gateway(gatewayId), gatewayId, this.#who);
  }

  async websearch(request: AiWebSearchRequest): Promise<ItxWebSearchAnswer> {
    return v.parse(WebSearchAnswer, await bodyOf("Web Search", await this.#ai.websearch(request)));
  }
}

export class ItxToMarkdown extends RpcTarget {
  readonly #ai: Pick<Ai, "toMarkdown">;
  constructor(ai: Pick<Ai, "toMarkdown">) {
    super();
    this.#ai = ai;
  }

  transform(files: ItxMarkdownDocument[], options?: ConversionRequestOptions): Promise<ConversionResponse[]>;
  transform(files: ItxMarkdownDocument, options?: ConversionRequestOptions): Promise<ConversionResponse>;
  transform(
    files: ItxMarkdownDocument | ItxMarkdownDocument[],
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse | ConversionResponse[]>;
  async transform(
    files: ItxMarkdownDocument | ItxMarkdownDocument[],
    options?: ConversionRequestOptions,
  ): Promise<ConversionResponse | ConversionResponse[]> {
    const parsed = v.safeParse(MarkdownDocuments, files);
    if (!parsed.success)
      throw codedError(
        "INVALID_INPUT",
        `toMarkdown takes { name, blob } (bytes or text), { name, data } (base64), or a list of them: ${v.summarize(parsed.issues)}`,
      );
    const documents = Array.isArray(parsed.output) ? parsed.output : [parsed.output];
    refuseOverMarkdownBound(documents.reduce((sum, file) => sum + leastBytesOf(file), 0));
    const blobs = documents.map((file) => ({
      name: file.name,
      blob: new Blob(["data" in file ? bytesOfBase64(file.data) : file.blob], {
        type: file.type || "application/octet-stream",
      }),
    }));
    refuseOverMarkdownBound(blobs.reduce((sum, { blob }) => sum + blob.size, 0));
    const results = await this.#ai.toMarkdown(blobs, options);
    return Array.isArray(parsed.output) ? results : results[0];
  }

  supported(): Promise<SupportedFileFormat[]> {
    return this.#ai.toMarkdown().supported();
  }
}

export class ItxAiGatewayTarget extends RpcTarget implements ItxAiGateway {
  readonly #gateway: AiGateway;
  readonly #id: string;
  readonly #who: ModelCaller;
  constructor(gateway: AiGateway, id: string, who: ModelCaller) {
    super();
    this.#gateway = gateway;
    this.#id = id;
    this.#who = who;
  }

  async getLog(logId: Parameters<ItxAiGateway["getLog"]>[0]) {
    try {
      return await this.#gateway.getLog(logId);
    } catch (error) {
      if (error instanceof Error && error.name === "AiGatewayLogNotFound")
        throw codedError("INVALID_INPUT", `AI Gateway has no log ${logId}: ${error.message}`);
      throw error;
    }
  }

  patchLog(...[logId, data]: Parameters<ItxAiGateway["patchLog"]>) {
    return this.#gateway.patchLog(logId, data);
  }

  getUrl(provider?: Parameters<ItxAiGateway["getUrl"]>[0]) {
    return this.#gateway.getUrl(provider);
  }

  async run(...[data, options]: Parameters<ItxAiGateway["run"]>) {
    const gateway = {
      id: this.#id,
      ...options?.gateway,
      metadata: stampedMetadata(options?.gateway?.metadata, this.#who),
    };
    return bodyOf("AI Gateway run", await this.#gateway.run(data, { ...options, gateway }));
  }
}

const WebSearchAnswer = v.looseObject({
  items: v.array(v.looseObject({ url: v.string(), title: v.string(), description: v.optional(v.string()) })),
  metadata: v.looseObject({
    query: v.string(),
    requestId: v.string(),
    latencyMs: v.pipe(v.number(), v.finite()),
  }),
});

const MarkdownDocument = v.union([
  v.object({
    name: v.pipe(v.string(), v.minLength(1)),
    blob: v.union([v.instance(Uint8Array), v.instance(ArrayBuffer), v.string()]),
    type: v.optional(v.string()),
  }),
  v.object({ name: v.pipe(v.string(), v.minLength(1)), data: v.string(), type: v.optional(v.string()) }),
]);
const MarkdownDocuments = v.union([MarkdownDocument, v.array(MarkdownDocument)]);

function leastBytesOf(file: v.InferOutput<typeof MarkdownDocument>): number {
  if ("data" in file) return Math.floor((file.data.length * 3) / 4);
  return typeof file.blob === "string" ? file.blob.length : file.blob.byteLength;
}

function refuseOverMarkdownBound(bytes: number) {
  if (bytes > TO_MARKDOWN_MAX_BYTES)
    throw codedError(
      "INVALID_INPUT",
      `toMarkdown takes at most ${TO_MARKDOWN_MAX_BYTES} bytes a call, all files together; these are ${bytes}`,
    );
}

function bytesOfBase64(data: string): Uint8Array {
  return decodeBase64(data, () => {
    throw codedError("INVALID_INPUT", "toMarkdown: a file's `data` is not base64");
  });
}

async function bodyOf(what: string, response: Response): Promise<unknown> {
  const bytes = response.body
    ? await readStreamUpTo(response.body, ANSWER_MAX_BYTES, () => {
        throw codedError(
          "INVALID_INPUT",
          `${what} answered more than ${ANSWER_MAX_BYTES} bytes, more than one call carries`,
        );
      })
    : new Uint8Array();
  if (!response.ok) {
    const message = `${what} answered HTTP ${response.status}: ${new TextDecoder().decode(bytes).slice(0, 1_000)}`;
    const kind = httpFailureKind(response);
    if (kind === "overloaded" || kind === "disconnected") throw unavailableError(kind, message);
    throw codedError("INVALID_INPUT", message, { status: response.status });
  }
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json")) return JSON.parse(new TextDecoder().decode(bytes));
  if (type.startsWith("text/")) return new TextDecoder().decode(bytes);
  return bytes;
}
