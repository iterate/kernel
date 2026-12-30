import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { bridgeKeyOf, bridgeToken, enrolUrlOf } from "./bridge-key.ts";
import { ProvideRefusal } from "./provide-state.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iterate-bridge-key-"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

test("bridgeKeyOf creates a mode-600 key file once and reuses it", async () => {
  const file = join(dir, "keys", "bridge.key");
  const first = await bridgeKeyOf(file);
  const second = await bridgeKeyOf(file);
  expect(second.key).toBe(first.key);
  expect(second.publicKey).toBe(first.publicKey);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("bridgeToken returns the access token on a single request without polling", async () => {
  const file = join(dir, "bridge.key");
  const key = await bridgeKeyOf(file);
  const secretToken = "tok_secret_bridge_value";
  const fetcher = vi.fn(async () =>
    Response.json({ access_token: secretToken, provide: "whatsapp" }),
  );
  vi.stubGlobal("fetch", fetcher);

  const token = await bridgeToken({
    address: "iterate.example.com",
    name: "whatsapp",
    key,
  });

  expect(token).toBe(secretToken);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each(["invalid_client", "invalid_scope"] as const)(
  "bridgeToken refuses immediately on %s with enrol link and rerun instruction, without polling",
  async (error) => {
    const file = join(dir, "bridge.key");
    const key = await bridgeKeyOf(file);
    const privateJwk = JSON.parse(readFileSync(file, "utf8")) as { d: string };
    const fetcher = vi.fn(async () =>
      Response.json({ error, error_description: "key not allowed yet" }, { status: 401 }),
    );
    vi.stubGlobal("fetch", fetcher);

    const expectedLink = enrolUrlOf({
      address: "iterate.example.com",
      name: "whatsapp",
      publicKey: key.publicKey,
      paths: ["/integrations/whatsapp/"],
    });

    let caught: unknown;
    try {
      await bridgeToken({
        address: "iterate.example.com",
        name: "whatsapp",
        key,
        paths: ["/integrations/whatsapp/"],
      });
    } catch (err) {
      caught = err;
    }

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(ProvideRefusal);
    const refusal = caught as ProvideRefusal;
    expect(refusal.state).toEqual({
      state: "notAllowed",
      why: "key not allowed yet.",
      link: expectedLink,
      waiting: false,
    });
    expect(refusal.message).toContain(expectedLink);
    expect(refusal.message).toMatch(/run this command again/i);
    expect(refusal.message).not.toContain(privateJwk.d);
  },
);

test("bridgeToken refuses wrong capability name without polling", async () => {
  const key = await bridgeKeyOf(join(dir, "bridge.key"));
  const fetcher = vi.fn(async () =>
    Response.json({ access_token: "tok_unused", provide: "calendar" }),
  );
  vi.stubGlobal("fetch", fetcher);

  await expect(
    bridgeToken({ address: "iterate.example.com", name: "whatsapp", key }),
  ).rejects.toSatisfy((error: unknown) => {
    return (
      error instanceof ProvideRefusal &&
      error.state.state === "notAllowed" &&
      error.state.waiting === false &&
      error.message.includes("itx.calendar") &&
      !error.message.includes("tok_unused")
    );
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("bridgeToken surfaces timeout and server denial immediately without retrying", async () => {
  const key = await bridgeKeyOf(join(dir, "bridge.key"));

  const timeoutFetch = vi.fn(async () => {
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  });
  vi.stubGlobal("fetch", timeoutFetch);
  await expect(
    bridgeToken({ address: "iterate.example.com", name: "whatsapp", key }),
  ).rejects.toThrow(/timeout/i);
  expect(timeoutFetch).toHaveBeenCalledTimes(1);

  const serverErrorFetch = vi.fn(async () =>
    Response.json(
      { error: "server_error", error_description: "upstream unavailable" },
      { status: 503 },
    ),
  );
  vi.stubGlobal("fetch", serverErrorFetch);
  await expect(
    bridgeToken({ address: "iterate.example.com", name: "whatsapp", key }),
  ).rejects.toThrow(/upstream unavailable/);
  expect(serverErrorFetch).toHaveBeenCalledTimes(1);
});
