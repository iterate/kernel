import type { SecretBodyField, SecretOperation } from "iterate/api";
import { ITX_PERSON_HEADER, stampedCallerOf, type Person } from "iterate/principal";
import { PLAIN_PAGE_ICON_SRC, plainPageCssHash, standalonePage } from "iterate/standalone-page";

// Safe inside HTML text and a double-quoted attribute only.
export const escaped = (text: string) =>
  text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

export function plainPage(
  request: Request,
  status: number,
  body: string,
  {
    formAction = "'none'",
    scriptNonce,
    style,
    wide = false,
    title = "iterate",
    mind = new URL(request.url).hostname,
  }: {
    formAction?: string;
    scriptNonce?: string;
    style?: string;
    wide?: boolean;
    title?: string;
    mind?: string;
  } = {},
): Response {
  const nonce = scriptNonce || crypto.randomUUID();
  const styles = style ? `${plainPageCssHash} 'nonce-${nonce}'` : plainPageCssHash;
  return new Response(
    standalonePage({
      title,
      head: style ? `<style nonce="${nonce}">${style}</style>` : "",
      body,
      wide,
      mind,
      reporter: nonce,
    }),
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src ${styles}; img-src 'self' ${PLAIN_PAGE_ICON_SRC}; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`,
        "x-frame-options": "DENY",
        // Not `no-referrer`: under it a form's POST sends `Origin: null`, and the boundary counts a
        // member's cookie on a write only from this origin, so the member would arrive signed out.
        "referrer-policy": "same-origin",
      },
    },
  );
}

// Browser specs' failure reports quote an element marked `role="alert"` and `data-type="error"`.
export function callbackPage(request: Request, status: number, text: string): Response {
  return plainPage(
    request,
    status,
    status >= 400
      ? `<p role="alert" data-type="error">${escaped(text)}</p>`
      : `<p>${escaped(text)}</p>`,
  );
}

export type PageCaller = { userId: string; email: string; member: boolean } | null;

export function admitted(request: Request, anyoneWithLink: boolean): { by: PageCaller } | Response {
  const person = request.headers.get(ITX_PERSON_HEADER);
  const signedIn = person ? (JSON.parse(person) as Person) : null;
  const by = signedIn && {
    userId: signedIn.userId,
    email: signedIn.email,
    member: stampedCallerOf(request).principal !== null,
  };
  if (anyoneWithLink || by?.member) return { by };
  if (by)
    return callbackPage(
      request,
      403,
      `You are signed in as ${by.email}, who is not a member of this mind.`,
    );
  const { pathname, search } = new URL(request.url);
  return new Response(null, {
    status: 303,
    headers: {
      location: `/sign-in?next=${encodeURIComponent(pathname + search)}`,
      "cache-control": "no-store",
    },
  });
}

export function useLines(
  use: {
    placement: "header" | "url";
    operations: readonly SecretOperation[];
    lendTo: readonly string[] | null;
    statementPaths?: readonly string[];
    bodyFields?: readonly SecretBodyField[];
  },
  anyoneWithLink: boolean,
): string {
  return [
    use.placement === "url" ? "<p>It may be placed in a URL.</p>" : "",
    ...(use.bodyFields?.length
      ? [
          "<p>It may also be sent inside the body of a request. A secret that is sent in a body is not kept from this mind's own code if that service shows it back. So give it only the reach that you would give the mind itself.</p>",
          ...use.bodyFields.map(({ method, url, field, form }) =>
            method === "GET"
              ? `<p>It may be sent inside the messages, in the field ${escaped(field)}, of a WebSocket opened to ${escaped(url)}.</p>`
              : `<p>It may be sent inside the body, in the field ${escaped(field)}, of a ${escaped(method)} ${form ? "of a form " : ""}to ${escaped(url)}.</p>`,
          ),
        ]
      : []),
    use.operations.includes("oauthClient")
      ? "<p>Only the vault may use this client for OAuth authorization and refresh. Check the client configuration and resource origins before saving.</p>"
      : use.operations.length
      ? `<p>The mind may sign and verify with it: ${use.operations.join(", ")}.</p>`
      : "",
    // oxlint-disable-next-line iterate/simple-truthiness-check -- null is every path; an empty list is no path
    use.lendTo === null
      ? "<p>The refresh of any secret of this mind may borrow it.</p>"
      : use.lendTo.length
        ? `<p>The refresh of these secrets may borrow it: ${use.lendTo.map(escaped).join(", ")}.</p>`
        : "",
    use.statementPaths
      ? `<p>A statement it signs may name these paths alone: ${use.statementPaths.map(escaped).join(", ")}.</p>`
      : "",
    anyoneWithLink ? "<p>Anyone with this link can use this page, signed in or not.</p>" : "",
  ].join("");
}
