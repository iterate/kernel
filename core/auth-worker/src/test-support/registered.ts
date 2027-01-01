import { identityHashOf, identityRecordText, signIdentityRecord } from "iterate/mind-identity";
import { identityIntakeResponse, identityLogResponse } from "../identity.ts";
import { base64url } from "iterate/signed";
import { sqliteStack, stackKeyPair } from "./index.ts";

export async function registered(zone: string) {
  const hostname = "iterate." + zone;
  const root = await stackKeyPair("root"), stack = await stackKeyPair();
  const { purpose: _, ...rootKey } = root.entry;
  const common = {
    version: 1 as const, rootKeys: [rootKey], threshold: 1,
    hostnames: [hostname], alsoKnownAs: [],
  };
  const genesis = identityRecordText({ ...common, prev: null, workingKeys: [], nonce: base64url(crypto.getRandomValues(new Uint8Array(16))) });
  const mindId = await identityHashOf(genesis);
  const { env, db } = sqliteStack({ mindId, controlPlaneHostname: hostname, zones: [zone] });
  db.prepare("insert into stack_key(id,key,public_key,seed) values (1,?,?,?)")
    .run(stack.row.key, stack.row.public_key, stack.row.seed);
  for (const record of [genesis, identityRecordText({ ...common, prev: mindId, workingKeys: [stack.entry] })]) {
    const signatures = [await signIdentityRecord(record, root.privateKey, root.row.key)];
    const answer = await identityIntakeResponse(env, new Request("https://" + hostname, {
      method: "POST", body: JSON.stringify({ record, signatures }),
    }));
    if (!answer.ok) throw Error("Could not register fixture");
  }
  return { env, db, hostname, mindId };
}

export function localIdentities(...stacks: Awaited<ReturnType<typeof registered>>[]) {
  return (request: Request) => {
    const { hostname, searchParams } = new URL(request.url);
    const peer = stacks.find(stack => stack.hostname === hostname);
    if (!peer) throw Error("No external fetch in this test");
    return identityLogResponse(peer.env, { hostname, after: searchParams.get("after") });
  };
}
