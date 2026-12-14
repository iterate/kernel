import { deadlineIn, jsonOf, textWithin } from "iterate/mind-identity-log";
import * as v from "valibot";
import { CLOUD_ACTOR } from "./key-rules.ts";

const CLOUD_DOCUMENT_PATH = "/.well-known/iterate-cloud";
const DOCUMENT_MAX_BYTES = 256 * 1024;
const DOCUMENT_READ_MS = 5000;

const CloudDocument = v.object({
  actor: v.literal(CLOUD_ACTOR),
  publicKey: v.pipe(v.string(), v.minLength(1)),
});

export async function cloudKeyRefusal(cloud: string, publicKey: string): Promise<string | null> {
  const host = new URL(cloud).host;
  const deadline = deadlineIn(DOCUMENT_READ_MS);
  const body = await fetch(`${cloud}${CLOUD_DOCUMENT_PATH}`, {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(DOCUMENT_READ_MS),
  })
    .then((answer) =>
      answer.status === 200 ? textWithin(answer, DOCUMENT_MAX_BYTES, deadline.expiry) : null,
    )
    .catch(() => null)
    .finally(deadline.clear);
  const document = body ? v.safeParse(CloudDocument, jsonOf(body)) : null;
  if (!document?.success) {
    console.info({ event: "auth.cloud-key-refused", cloud, answered: false });
    return `${host} did not answer with an iterate Cloud's key at ${cloud}${CLOUD_DOCUMENT_PATH}, so this mind cannot check the key in this link. Nothing was added. Try again later.`;
  }
  if (document.output.publicKey !== publicKey) {
    console.info({ event: "auth.cloud-key-refused", cloud, answered: true });
    return `${host} publishes another key than the one in this link, so this is not its key. Nothing was added.`;
  }
  return null;
}
