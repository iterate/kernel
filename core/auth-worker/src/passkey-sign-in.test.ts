// passkey-sign-in.test.ts — WHAT THE SIGN-IN PAGE SAYS WHEN THE BROWSER GIVES NO PASSKEY: its
// script, run against a stand-in page, never shows the browser's own words.
import vm from "node:vm";
import { expect, test } from "vitest";
import { passkeySignIn, STATUS_SCRIPT } from "./pages.ts";

function signInPageWith(credentials: { get(): Promise<unknown> } | undefined) {
  const line = {
    textContent: "",
    classList: { add() {}, remove() {} },
    role: "",
    setAttribute(_: string, value: string) {
      this.role = value;
    },
    scrollIntoView() {},
  };
  let submit = (_: { preventDefault(): void }) => {};
  const form = {
    dataset: { next: "/" },
    addEventListener: (_: string, listener: typeof submit) => (submit = listener),
  };
  const page = vm.createContext({
    document: { getElementById: (id: string) => (id === "passkey" ? form : line) },
    navigator: { credentials },
    fetch: async () => Response.json({ statement: "s", challenge: "AA" }),
    location: { hostname: "example.com" },
    DOMException,
    AbortController,
    atob,
    btoa,
  });
  page.window = page;
  vm.runInContext(STATUS_SCRIPT + passkeySignIn("/", { alone: true, asksAtOpen: true }).script, page);
  return { line, press: () => submit({ preventDefault() {} }) };
}

const settled = () => new Promise((resolve) => setTimeout(resolve));

test("a browser with no WebAuthn gets one plain sentence, at open and at a press", async () => {
  const { line, press } = signInPageWith(undefined);
  expect(line.textContent).toBe("This browser cannot use a passkey. Open this page in another browser.");
  press();
  expect(line.textContent).toBe("This browser cannot use a passkey. Open this page in another browser.");
});

test("a refusal by the browser ends the ask at open with no word, and a press says what failed", async () => {
  const refused = new DOMException("Resident credentials are not supported", "NotSupportedError");
  const { line, press } = signInPageWith({ get: () => Promise.reject(refused) });
  await settled();
  expect(line.textContent).toBe("");
  press();
  await settled();
  expect([line.textContent, line.role]).toEqual(["The passkey did not sign you in.", "alert"]);
});
