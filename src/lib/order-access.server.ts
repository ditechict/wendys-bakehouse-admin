import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A payment link is an unguessable bearer capability issued only after an
 * order has been committed. Never send the signing key to the browser.
 *
 * A dedicated ORDER_PAYMENT_ACCESS_SECRET is recommended. The existing
 * server-only Supabase service key provides a safe fallback for deployments
 * that have not configured a separate secret yet.
 */
function signingKey(): string {
  const key = process.env["ORDER_PAYMENT_ACCESS_SECRET"] || process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!key || key.length < 24) throw new Error("Payment access is not configured.");
  return key;
}

function sign(message: string): string {
  return createHmac("sha256", signingKey()).update(message).digest("hex");
}

function verify(expectedHex: string, supplied: string, expiresAt: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(supplied) || !Number.isFinite(Date.parse(expiresAt))) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(supplied, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Bank-transfer payment-page capability. Bound to the order's expiry field. */
export function issueOrderPaymentAccess(id: string, reference: string, expiresAt: string): string {
  return sign(`wendys:bank-transfer:v2:${id}:${reference}:${expiresAt}`);
}

export function verifyOrderPaymentAccess(
  id: string,
  reference: string,
  supplied: string,
  expiresAt: string,
): boolean {
  if (!Number.isFinite(Date.parse(expiresAt))) return false;
  return verify(issueOrderPaymentAccess(id, reference, expiresAt), supplied, expiresAt);
}

/** Lifetime of the token placed in the card confirmation link fragment. */
export const ORDER_STATE_ACCESS_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Short-lived capability for the card confirmation page. The token lives in
 * the URL fragment, so it is never sent to the server in a request URL or to
 * third-party referrers. Its purpose is separate from the bank-transfer token.
 */
export function issueOrderStateAccess(id: string, reference: string, expiresAt: string): string {
  return sign(`wendys:order-state:v1:${id}:${reference}:${expiresAt}`);
}

export function verifyOrderStateAccess(
  id: string,
  reference: string,
  supplied: string,
  expiresAt: string,
): boolean {
  if (!Number.isFinite(Date.parse(expiresAt))) return false;
  return verify(issueOrderStateAccess(id, reference, expiresAt), supplied, expiresAt);
}

/** Build a confirmation URL with the capability kept in the URL fragment. */
export function buildOrderConfirmedUrl(
  origin: string,
  reference: string,
  access: string,
  expiresAt: string,
): string {
  const url = new URL("/order-confirmed", origin);
  url.searchParams.set("ref", reference);
  url.hash = new URLSearchParams({ access, expires: expiresAt }).toString();
  return url.toString();
}