import { isDevMind } from "../dev-mind.ts";
import { afterEach, expect, test, vi } from "vitest";
import { devMindSessionCookie } from "../access-sign-in.ts";
import { authResponse } from "../http.ts";
import { sqliteStack } from "../test-support/index.ts";
import { gadgetPhotos } from "./catalog.ts";
import { DEVICE_CODE_GRANT } from "./protocol.ts";

const issuer = "https://iterate.example.com";
const gadgets = "https://gadgets.example.com";
const models = [
  {
    id: "voice-unit",
    name: "Home Voice Preview",
    target: "voice",
    shortName: "Voice PE",
    image: "/gadget-images/voice.png",
  },
  {
    id: "satellite1",
    name: "Example Satellite1",
    target: "satellite1",
    image: "/gadget-images/satellite1.jpg",
  },
  { id: "desk-display", name: "Desk Display", target: "lcd_2", image: "/gadget-images/lcd_2.webp" },
];
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
afterEach(() => {
  vi.unstubAllGlobals();
});

function catalog(rows = models) {
  const get = vi.fn(async () => Response.json({ version: 1, gadgets: rows }));
  vi.stubGlobal("fetch", get);
  return get;
}

test("older gadget labels resolve only one model and send no gadget details to the catalogue", async () => {
  const get = catalog();
  const { env } = sqliteStack();
  const photo = gadgetPhotos(env);
  for (const [name, file] of [
    ["Office Voice PE ABCD", "voice.png"],
    ["Office Satellite1 EFA1", "satellite1.jpg"],
    ["Iterate Home Voice Preview", "voice.png"],
    ["Iterate lcd_2", "lcd_2.webp"],
    ["satellite1-ABCDEF", "satellite1.jpg"],
  ]) {
    expect(await photo({ name: name!, gadget: true })).toEqual({
      origin: gadgets,
      href: gadgets + "/gadget-images/" + file,
    });
  }
  expect(await photo({ name: "Satellite1", gadget: false })).toBeUndefined();
  expect(await photo({ name: "not-a-satellite1", gadget: true })).toBeUndefined();
  expect(await photo({ name: "Iterate Kitchen", gadget: true })).toBeUndefined();
  expect(await photo({ name: "Voice PE", model: "missing", gadget: true })).toBeUndefined();
  await gadgetPhotos(env)({ name: "Voice PE", gadget: true });
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    gadgets + "/gadgets/catalog.json",
    expect.objectContaining({
      redirect: "manual",
      headers: { accept: "application/json" },
    }),
  );
});

test("a claimed image is never fetched or rendered unless it is in this mind's catalogue", async () => {
  const get = catalog();
  const photo = gadgetPhotos(sqliteStack().env);
  for (const uri of [
    gadgets + "/device-images/voice.png",
    "https://other.example.com/gadget-images/voice.png",
    gadgets + ".evil.example/gadget-images/voice.png",
    gadgets + "/gadget-images/voice.png?visitor=me",
    gadgets + "/gadget-images/../track.png",
    gadgets + "/gadget-images/voice.svg",
    gadgets + "/gadget-images/voice.png#x",
  ])
    expect(await photo({ name: "Kitchen", logoUri: uri, gadget: false })).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
  expect(
    await photo({ name: "Kitchen", logoUri: gadgets + "/gadget-images/unknown.png", gadget: true }),
  ).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(1);
});

test("a missing, malformed or ambiguous catalogue falls back without stopping sign-in", async () => {
  const hint = { name: "Voice PE", gadget: true };
  for (const bad of ["//somewhere.example/file.png", "/gadget-images/a.png?x", "/../evil.webp"]) {
    catalog([{ ...models[0]!, image: bad }]);
    expect(await gadgetPhotos(sqliteStack().env)(hint)).toBeUndefined();
  }
  catalog([...models, { ...models[2]!, shortName: "Voice PE" }]);
  expect(await gadgetPhotos(sqliteStack().env)(hint)).toBeUndefined();
  vi.stubGlobal("fetch", async () => {
    throw new Error("offline");
  });
  expect(await gadgetPhotos(sqliteStack().env)(hint)).toBeUndefined();
});

test.for([
  {
    label: "Iterate Kitchen",
    logo_uri: gadgets + "/gadget-images/voice.png",
    model: "",
    file: "voice.png",
  },
  { label: "A gadget", logo_uri: "", model: "lcd_2", file: "lcd_2.webp" },
  { label: "Office Satellite1 EFA1", logo_uri: "", model: "", file: "satellite1.jpg" },
  { label: "Other", logo_uri: "https://foreign.example/image.png", model: "", file: "" },
])(
  "$label retains its picture through gadget confirmation and consent",
  async ({ label, logo_uri, model, file }) => {
    const { env } = sqliteStack({ devMind: true });
    catalog();
    const auth = (path: string, init: RequestInit = {}) =>
      authResponse(new Request(new URL(path, issuer), init), env, ctx);
    expect(await isDevMind(env)).toBe(true);
    const login = await devMindSessionCookie(
      env,
      new Request(issuer + "/sign-in/access"),
      "owner@example.net",
    );
    if ("refused" in login) throw Error(login.refused);
    const cookie = login.cookies[0]!.split(";")[0]!;
    const registered = await auth("/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: label,
        ...(logo_uri && { logo_uri }),
        token_endpoint_auth_method: "none",
        grant_types: [DEVICE_CODE_GRANT, "refresh_token"],
      }),
    });
    expect(registered.ok).toBe(true);
    const { client_id } = (await registered.json()) as { client_id: string };
    const started = await auth("/oauth2/device_authorization", {
      method: "POST",
      body: new URLSearchParams({
        client_id,
        resource: issuer + "/api",
        ...(model && { gadget_model: model }),
      }),
    });
    expect(started.ok).toBe(true);
    const { verification_uri_complete: url, user_code } = (await started.json()) as {
      verification_uri_complete: string;
      user_code: string;
    };
    async function check(response: Response) {
      expect(response.status).toBe(200);
      const html = await response.text();
      const policy = response.headers.get("content-security-policy");
      expect(html).not.toContain("foreign.example");
      expect(policy).not.toContain("foreign.example");
      if (file) {
        expect(html).toContain(
          'src="' + gadgets + "/gadget-images/" + file + '" alt="" referrerpolicy="no-referrer"',
        );
        expect(policy).toContain("img-src data: " + gadgets);
      } else {
        expect(html).toContain('data-client-mark="initials"');
        expect(policy).not.toContain(gadgets);
      }
      expect(html).toContain(label);
      return html;
    }
    await check(await auth(url, { headers: { cookie } }));
    const confirm = await auth(url, {
      method: "POST",
      headers: { cookie, origin: issuer },
      body: new URLSearchParams({ action: "confirm", user_code }),
    });
    expect(confirm.status).toBe(303);
    const consent = await auth(confirm.headers.get("location")!, { headers: { cookie } });
    const html = await check(consent);
    expect(html).toContain("registered itself");
    const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
    expect(handle).toBeTruthy();
    const consentCookie = consent.headers.get("set-cookie")!.split(";")[0]!;
    const approved = await auth("/oauth2/auth", {
      method: "POST",
      headers: { origin: issuer, cookie: cookie + "; " + consentCookie },
      body: new URLSearchParams({ handle: handle!, decision: "allow" }),
    });
    expect(approved.status).toBe(302);
    const callback = await auth(approved.headers.get("location")!, { headers: { cookie } });
    expect(callback.headers.get("location")).toContain("outcome=approved");
    await check(await auth("/sessions", { headers: { cookie } }));
  },
);
