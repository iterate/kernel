import { expect, test, vi } from "vitest";
import { brokered, brokeredByMeld } from "./cloud-client.ts";

const CLOUD = "https://cloud.example.com";

test("a brokered request carries its statement in a header that Workers Logs redact by its name", async () => {
  const sent: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    sent.push(request);
    return new Response("ok");
  });
  await brokered(
    async () => ({ statement: "{}", signature: "s" }),
    CLOUD,
    "github",
    "t",
  )(new Request(`${CLOUD}/clients/github/token`));

  const carried = [...sent[0]!.headers.keys()].filter((name) => name.includes("statement"));
  // Workers Logs write "REDACTED" for a name with one of these; any other header is kept whole
  expect(carried).toEqual(["iterate-auth-statement"]);
  expect(carried[0]).toMatch(/auth|key|secret|token|jwt/);
});

test("a mind with no key asks the Cloud with its meld with the mind that the Cloud names, and a Cloud that names none is not asked", async () => {
  const sent: Request[] = [];
  let document: Record<string, unknown> = {
    mind: "iterate.example.com",
    clients: {
      github: {
        clientId: "client",
        authorizationEndpoint: "https://github.example/authorize",
        redirectUri: `${CLOUD}/clients/github/callback`,
        tokenEndpoint: `${CLOUD}/clients/github/token`,
        urls: ["https://api.github.example"],
      },
    },
  };
  vi.stubGlobal("fetch", async (input: Request | string) => {
    if (typeof input === "string") return Response.json(document);
    sent.push(input);
    return new Response("ok");
  });
  const asked: string[][] = [];
  const ask = brokeredByMeld(
    async (mind, url) => {
      asked.push([mind, url]);
      return "meld-token";
    },
    CLOUD,
    "github",
  );
  await ask(new Request(`${CLOUD}/clients/github/token`, { method: "POST", body: "code=c" }));
  expect(asked).toEqual([["iterate.example.com", `${CLOUD}/clients/github/token`]]);
  expect(sent[0]!.headers.get("authorization")).toBe("Bearer meld-token");
  expect(sent[0]!.headers.has("iterate-auth-statement")).toBe(false);
  expect(sent[0]!.redirect).toBe("manual");
  // another origin is never asked, whatever the token
  await expect(ask(new Request("https://other.example.com/clients/github/token"))).rejects.toThrow(
    "is not this secret's Cloud",
  );
  document = { clients: document.clients };
  await expect(ask(new Request(`${CLOUD}/clients/github/token`))).rejects.toThrow(
    "names no mind of its own",
  );
  expect(sent).toHaveLength(1);
});
