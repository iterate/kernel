// THE DEVICE SIGN-IN (RFC 8628) on oauth4webapi, for an issuer that offers it
// (`device_authorization_endpoint` in its metadata): no listener, no browser on this computer, and
// no scheduled polling. Interactive terminals wait for Return once after approval; noninteractive
// environments save a private expiring pending session on disk so rerunning the command finishes.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import * as oauth from "oauth4webapi";
import * as v from "valibot";
import { authorizationServerOf, type DiscoveredMind } from "iterate/oauth";
import { isCodingAgent } from "../coding-agent.ts";
import { CONFIG_DIR, type StoredSession, writePrivateJson } from "../config.ts";
import { registerClient, requestOptions, sessionFromTokens } from "../oauth.ts";
import { terminalQrCode, type TerminalScreen } from "./qr.ts";

const PendingDeviceLogin = v.object({
  clientId: v.string(),
  deviceCode: v.string(),
  userCode: v.string(),
  verificationUri: v.string(),
  verificationUriComplete: v.optional(v.string()),
  expiresAt: v.pipe(v.number(), v.finite()),
});
type PendingDeviceLogin = v.InferOutput<typeof PendingDeviceLogin>;

const PendingDeviceLogins = v.record(v.string(), PendingDeviceLogin);

export async function codeLogin(input: {
  mind: DiscoveredMind;
  resource: string;
  clientName: string;
  print: (line: string) => void;
  colors: boolean;
  screen?: TerminalScreen;
  through?: (approvalPage: string) => string;
  interactive?: boolean;
  stdin?: NodeJS.ReadableStream;
  pendingDir?: string;
  now?: () => number;
}): Promise<StoredSession> {
  const { mind, resource } = input;
  const issuer = mind.issuer;
  if (!mind.endpoints.deviceAuthorization)
    throw new Error(`${new URL(issuer).host} does not offer the device sign-in.`);
  const as = authorizationServerOf(mind);
  const now = input.now ?? Date.now;
  const interactive = input.interactive ?? (Boolean(process.stdin.isTTY) && !isCodingAgent(process.env));
  const pendingFile = join(input.pendingDir ?? CONFIG_DIR, "device-login.json");
  const key = JSON.stringify([issuer, mind.endpoints.token, resource]);
  const entries = readPendingMap(pendingFile);
  const pending = entries[key];
  if (pending && pending.expiresAt <= now()) input.print("The previous sign-in code expired. Starting a new one.");
  for (const [k, entry] of Object.entries(entries)) if (entry.expiresAt <= now()) delete entries[k];

  const fresh = !entries[key];
  if (fresh) {
    const client = await registerClient(mind, {
      client_name: input.clientName,
      token_endpoint_auth_method: "none",
      grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
    });
    const challenge = await oauth.processDeviceAuthorizationResponse(
      as,
      client,
      await oauth.deviceAuthorizationRequest(
        as,
        client,
        oauth.None(),
        { scope: "iterate", resource },
        requestOptions(issuer),
      ),
    );
    const expiresInSeconds = Math.min(challenge.expires_in, 300);
    entries[key] = {
      clientId: client.client_id,
      deviceCode: challenge.device_code,
      userCode: challenge.user_code,
      verificationUri: challenge.verification_uri,
      verificationUriComplete: challenge.verification_uri_complete,
      expiresAt: now() + expiresInSeconds * 1000,
    };
    writePrivateJson(pendingFile, entries);
  }
  const attempt = entries[key]!;
  // Another process may have started a different sign-in in the meantime.
  const clear = () => {
    const current = readPendingMap(pendingFile);
    if (current[key]?.deviceCode !== attempt.deviceCode) return;
    delete current[key];
    if (Object.keys(current).length) writePrivateJson(pendingFile, current);
    else rmSync(pendingFile, { force: true });
  };
  if (fresh) {
    printChallenge(input, attempt, interactive, now());
    if (!interactive) throw new Error("Waiting for approval of code " + attempt.userCode + ". Then run iterate login again.");
    const wait = await waitForReturn(input.stdin ?? process.stdin, attempt.expiresAt - now());
    if (wait === "eof") throw new Error("Input closed. Run iterate login again after approval.");
    if (wait === "timeout" || now() >= attempt.expiresAt) {
      clear();
      throw new Error(refusalMessage("expired_token"));
    }
  }

  const started = now();
  const client = { client_id: attempt.clientId };
  try {
    const tokens = await oauth.processDeviceCodeResponse(as, client,
      await oauth.deviceCodeGrantRequest(as, client, oauth.None(), attempt.deviceCode, {
        ...requestOptions(issuer), additionalParameters: { resource },
      }),
    );
    clear();
    return sessionFromTokens(tokens, mind, client.client_id, started);
  } catch (error) {
    if (!(error instanceof oauth.ResponseBodyError) || error.status >= 500) throw error;
    if (error.error === "authorization_pending" || error.error === "slow_down") {
      printChallenge(input, attempt, false, now());
      throw new Error(pendingMessage(attempt.userCode, error.error === "slow_down"));
    }
    clear();
    throw new Error(refusalMessage(error.error, error.error_description));
  }
}

/** Whether the person sees the colors written to a stream: a terminal (`isTTY`) that is not
 *  `TERM=dumb`, and no `NO_COLOR` (https://no-color.org). `FORCE_COLOR` decides first, as in Node:
 *  `0` or `false` is no colors, any other value is colors. */
export function showsColors(isTTY: boolean | undefined, env: Record<string, string | undefined>) {
  if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  return isTTY === true && !env.NO_COLOR && env.TERM !== "dumb";
}

function printChallenge(
  input: {
    print: (line: string) => void;
    colors: boolean;
    screen?: TerminalScreen;
    through?: (approvalPage: string) => string;
  },
  pending: PendingDeviceLogin,
  interactive: boolean,
  nowMs: number,
) {
  const remainingSeconds = Math.max(1, Math.ceil((pending.expiresAt - nowMs) / 1000));
  const expiresText =
    remainingSeconds < 60
      ? `${remainingSeconds} second${remainingSeconds === 1 ? "" : "s"}`
      : `${Math.round(remainingSeconds / 60)} minute${Math.round(remainingSeconds / 60) === 1 ? "" : "s"}`;
  const instruction = interactive
    ? `The code expires in ${expiresText}. After approving in your browser, press Return to finish.`
    : `The code expires in ${expiresText}. After approving in your browser, run \`iterate login\` again to finish.`;
  // the page and the link on lines of their own, so a terminal or an agent's transcript copies them
  const through = input.through?.(pending.verificationUriComplete || pending.verificationUri);
  if (through) {
    input.print("\nTo sign in, open this page in a browser on any device:\n");
    input.print(`  ${through}\n`);
    input.print(`It ends at the code:  ${pending.userCode}\n`);
    const qrCode = terminalQrCode(through, input.colors, input.screen, ["", instruction]);
    if (qrCode) {
      input.print("Or scan this QR code. It opens the same page:\n");
      input.print(`${qrCode}\n`);
    }
  } else {
    input.print("\nTo sign in, open this page in a browser on any device:\n");
    input.print(`  ${pending.verificationUri}\n`);
    input.print(`and enter the code:  ${pending.userCode}\n`);
  }
  if (!through && pending.verificationUriComplete) {
    const link = `  ${pending.verificationUriComplete}`;
    const qrCode = terminalQrCode(pending.verificationUriComplete, input.colors, input.screen, [
      "",
      link,
      "",
      instruction,
    ]);
    if (qrCode) {
      input.print("Or scan this QR code, or open the link under it. Both fill in the code:\n");
      input.print(`${qrCode}\n`);
    } else input.print("Or open this link. It fills in the code:\n");
    input.print(`${link}\n`);
  }
  input.print(instruction);
}

function waitForReturn(
  input: NodeJS.ReadableStream,
  timeoutMs: number,
): Promise<"returned" | "eof" | "timeout"> {
  if (timeoutMs <= 0) return Promise.resolve("timeout");
  return new Promise((resolve) => {
    const rl = createInterface({ input });
    let settled = false;
    const finish = (outcome: "returned" | "eof" | "timeout") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    rl.once("line", () => finish("returned"));
    rl.once("close", () => finish("eof"));
  });
}

function readPendingMap(file: string): Record<string, PendingDeviceLogin> {
  if (!existsSync(file)) return {};
  try {
    const parsed = v.safeParse(PendingDeviceLogins, JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) return parsed.output;
  } catch {
    // corrupt ephemeral pending state is discarded
  }
  rmSync(file, { force: true });
  return {};
}

function pendingMessage(userCode: string, slowDown: boolean) {
  return slowDown
    ? `The issuer asked to wait a moment before checking again. After approving code ${userCode} in your browser, run \`iterate login\` again.`
    : `Sign-in for code ${userCode} has not been approved yet. Finish approving in your browser, then run \`iterate login\` again.`;
}

function refusalMessage(error: string, description?: string) {
  if (error === "access_denied") return "Sign-in was declined.";
  if (error === "expired_token")
    return "The code expired before anyone approved it. Run `iterate login` again.";
  return `Sign-in failed (${error}${description ? `: ${description}` : ""}). Run \`iterate login\` again.`;
}
