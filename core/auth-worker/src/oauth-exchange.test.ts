import { identityHashOf, identityRecordText, signIdentityRecord } from "iterate/mind-identity";
import { identityIntakeResponse, identityLogResponse } from "./identity.ts";
import { signedByStack } from "./stack-key.ts";
import { base64url, signedMlDsa65, statementText, VAULT_EXCHANGE } from "iterate/signed";
import { expect, test, vi } from "vitest";
import { verifiedStatement } from "./keys.ts";
import { sqliteStack, stackKeyPair } from "./test-support/index.ts";

test("only the vault accepts its local stack proof, once, even with concurrent delivery", async () => {
  const { db, env } = sqliteStack();
  const { privateKey, row } = await stackKeyPair();
  db.prepare("insert into stack_key(id,key,public_key,seed) values (1,?,?,?)").run(row.key, row.public_key, row.seed);
  const actor = "a".repeat(64);
  const at = Date.now();
  const sign = (type: string, from = actor, mind = actor, expires = at + 60_000) =>
    signedMlDsa65(statementText({
      mind, from, fromHost: "iterate.example.com", type, path: "/secrets/client", at, expires,
      payload: { url: "https://iterate.example.com", digest: "example", method: "POST" },
    }), privateKey, row.key);
  const check = async (proof: ReturnType<typeof sign>) => verifiedStatement(env, await proof, { exchange: true });
  const proof = sign(VAULT_EXCHANGE);
  expect(await verifiedStatement(env, await proof)).toHaveProperty("refused");
  expect(await check(sign("example/ordinary"))).toHaveProperty("refused");
  expect(await check(sign(VAULT_EXCHANGE, "b".repeat(64)))).toHaveProperty("refused");
  expect(await check(sign(VAULT_EXCHANGE, actor, "b".repeat(64)))).toHaveProperty("refused");
  expect(await check(sign(VAULT_EXCHANGE, actor, actor, at + 61_000))).toHaveProperty("refused");
  const results = await Promise.all([check(proof), check(proof)]);
  expect(results.filter(result => "signer" in result)).toHaveLength(1);
  expect(results).toContainEqual({ refused: "the statement was seen before" });
  db.close();
});

async function registered(zone: string) {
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
    expect(answer.ok).toBe(true);
  }
  return { env, db, hostname, mindId };
}

test("two registered minds verify a one-use exchange without granting event delivery", async () => {
  const borrower = await registered("borrower.example"), host = await registered("issuer.example");
  const peers = new Map([borrower, host].map(p => [p.hostname, p]));
  vi.stubGlobal("fetch", (request: Request) => {
    const { hostname, searchParams } = new URL(request.url);
    return identityLogResponse(peers.get(hostname)!.env, { hostname, after: searchParams.get("after") });
  });
  try {
    const proof = await signedByStack(borrower.env, {
      type: VAULT_EXCHANGE, path: "/secrets/app", mind: host.hostname, expiresInSeconds: 60,
      payload: { method: "POST", url: "https://" + host.hostname, digest: "example" },
    });
    expect(await verifiedStatement(host.env, proof)).toHaveProperty("refused");
    expect(await verifiedStatement(host.env, proof, { exchange: true })).toMatchObject({
      signer: { principal: { actor: borrower.mindId, hostname: borrower.hostname, kind: "mind" } },
    });
    expect(await verifiedStatement(host.env, proof, { exchange: true })).toHaveProperty("refused");
  } finally {
    vi.unstubAllGlobals();
    borrower.db.close();
    host.db.close();
  }
});
