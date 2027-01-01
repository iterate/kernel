import { registered, localIdentities } from "./test-support/registered.ts";
import { signedByStack } from "./stack-key.ts";
import { signedMlDsa65, statementText, VAULT_EXCHANGE } from "iterate/signed";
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

test("two registered minds verify a one-use exchange without granting event delivery", async () => {
  const borrower = await registered("borrower.example"), host = await registered("issuer.example");
  vi.stubGlobal("fetch", localIdentities(borrower, host));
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
