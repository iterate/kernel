import type { SecretOperation } from "iterate/api";

const list = (values: readonly string[]) => (values.length ? values.join(", ") : "none");
const quoted = (values: readonly string[]) =>
  values.map((value) => JSON.stringify(value)).join(", ");

export function operationRefusal(
  verb: SecretOperation,
  path: string,
  operations: readonly SecretOperation[],
): string {
  return `${verb}: ${path} was not made to answer it: its operations are ${list(operations)}. Name the operation when the secret is made: itx.secrets.set(${JSON.stringify(path)}, material, { urls, operations: [${quoted([...operations, verb])}] }). collectFromUser and beginOAuth take the same option, which the person who gives the secret sees. A set replaces the whole secret, so give its material and its other options again.`;
}

export function placementRefusal(path: string): string {
  return `itx.fetch: the secret ${path} is placed in headers alone, so it is not put into a request's URL. Name the placement when the secret is made: itx.secrets.set(${JSON.stringify(path)}, material, { urls, placement: "url" }). collectFromUser and beginOAuth take the same option. A set replaces the whole secret, so give its material and its other options again.`;
}

export function lendRefusal(path: string, borrower: string, lendTo: readonly string[]): string {
  return `secrets: ${path} does not lend to ${borrower}: it lends to ${list(lendTo)}. Name the borrower when the secret is made: itx.secrets.set(${JSON.stringify(path)}, material, { urls, lendTo: [${quoted([...lendTo, borrower])}] }). collectFromUser and beginOAuth take the same option. A set replaces the whole secret, so give its material and its other options again.`;
}
