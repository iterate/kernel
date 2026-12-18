import { WorkerEntrypoint } from "cloudflare:workers";
import { releasedAnswer } from "iterate/lib";
import { SECRET_FRAMES_HEADER, SECRET_PATH, SECRET_USE_HEADER } from "iterate/secret-placeholder";
import type { SecretsService, SecretVerb, SecretVerbs } from "iterate/workers";
import { INDEX, SET } from "./approvals-index.ts";
import { cloudOffered } from "./cloud-client.ts";
import type { Env } from "./env.ts";
import { refreshBrokeredGrants } from "./grant-refresh.ts";
import { relayFillingFrames } from "./frame-relay.ts";
import { secretsResponse } from "./http.ts";
import { actsGate, secretObject } from "./objects.ts";
import { listSetSecrets } from "./secret-list.ts";
import { cloudOriginOf } from "./secrets.ts";
import { STACK_SECRET_PATHS } from "./stack-secrets.ts";
import { waitingApprovals } from "./waiting.ts";

export class Secrets extends WorkerEntrypoint<Env> implements SecretsService {
  fetch(request: Parameters<SecretsService["fetch"]>[0]) {
    return secretsResponse(request, this.env);
  }

  /* oxlint-disable iterate/mechanical-class-impl -- generic V links verb to input and answer */
  secret<V extends SecretVerb>(path: string, verb: V, input: SecretVerbs[V]["input"]) {
    return secretObject(this.env, path).secret(path, verb, input) as Promise<
      SecretVerbs[V]["answer"]
    >;
  }
  /* oxlint-enable iterate/mechanical-class-impl */

  async listSecrets() {
    const set = this.env.APPROVALS.getByName(SET);
    return listSetSecrets({
      list: { paths: async () => [...new Set([...(await set.paths()), ...STACK_SECRET_PATHS])] },
      secretOf: (path) => {
        const secret = secretObject(this.env, path);
        return {
          describe: (asked) => releasedAnswer(secret.secret(asked, "describe", undefined)),
          keepListed: (asked) => secret.keepListed(asked),
        };
      },
    });
  }

  async cloud(origin: Parameters<SecretsService["cloud"]>[0]) {
    return cloudOffered(cloudOriginOf(origin, "secrets.cloud"));
  }

  async refreshGrants(after?: Parameters<SecretsService["refreshGrants"]>[0]) {
    return refreshBrokeredGrants(
      {
        set: () => this.listSecrets(),
        refresh: (path) => releasedAnswer(secretObject(this.env, path).refreshGrant(path)),
      },
      after,
    );
  }

  async act(input: Parameters<SecretsService["act"]>[0]) {
    return actsGate(this.env).act(input);
  }

  async approvedAct(digest: string) {
    return actsGate(this.env).approved(digest);
  }

  async actNotDone(digest: string) {
    return actsGate(this.env).notDone(digest);
  }

  // Only the mind's own code comes this way (the boundary's Door): never a member's session.
  async setActRules(input: Parameters<SecretsService["setActRules"]>[0]) {
    return actsGate(this.env).setRules({ rules: input.rules, by: { mind: input.from } });
  }

  async proposeActRule(input: Parameters<SecretsService["proposeActRule"]>[0]) {
    return actsGate(this.env).propose(input);
  }

  async actRules() {
    const { locked, rules } = await actsGate(this.env).state();
    return { locked, rules };
  }

  async waitingApprovals() {
    return waitingApprovals({
      index: this.env.APPROVALS.getByName(INDEX),
      secretOf: (path) => secretObject(this.env, path),
      gate: actsGate(this.env),
    });
  }
}

// Only egress binds this entrypoint, so no caller's copy of `SECRET_USE_HEADER` reaches it.
export class SecretUse extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const path = request.headers.get(SECRET_USE_HEADER) ?? "";
    if (!SECRET_PATH.test(path))
      return new Response(`itx.fetch: ${JSON.stringify(path)} names no secret\n`, { status: 403 });
    const answer = await this.env.SECRET.getByName(path).fetch(request);
    // The secret's object marks the 101 of a socket whose frames it fills (SECRET_FRAMES_HEADER),
    // having checked that its bodyFields name them. Every other answer goes back as it came, so
    // every other socket runs with no code of the vault in its path.
    if (!answer.headers.has(SECRET_FRAMES_HEADER) || !answer.webSocket) return answer;
    const service = answer.webSocket;
    const headers = new Headers(answer.headers);
    headers.delete(SECRET_FRAMES_HEADER);
    const [caller, relayed] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    service.accept();
    relayed.accept();
    const url = request.url.split("#")[0] ?? request.url;
    // A fresh stub for each fill: the socket can outlive the object's code.
    relayFillingFrames(
      service,
      relayed,
      (frame) => this.env.SECRET.getByName(path).fillFrame(path, url, frame),
      { path, url },
    );
    return new Response(null, { status: 101, webSocket: caller, headers });
  }
}
