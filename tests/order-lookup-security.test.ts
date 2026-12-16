import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import {
  buildOrderConfirmedUrl,
  issueOrderPaymentAccess,
  issueOrderStateAccess,
  verifyOrderPaymentAccess,
  verifyOrderStateAccess,
} from "../src/lib/order-access.server.ts";
import {
  createLookupRateLimiter,
  lookupClientKey,
} from "../src/lib/order-lookup-rate-limit.server.ts";

const original = process.env.ORDER_PAYMENT_ACCESS_SECRET;
before(() => {
  process.env.ORDER_PAYMENT_ACCESS_SECRET = "e2e-test-signing-secret-keep-out-of-production-123";
});
after(() => {
  if (original === undefined) delete process.env.ORDER_PAYMENT_ACCESS_SECRET;
  else process.env.ORDER_PAYMENT_ACCESS_SECRET = original;
});

const EXPIRES = "2026-12-17T15:00:00.000Z";

test("card confirmation token is bound to order, reference, and expiry", () => {
  const token = issueOrderStateAccess("order-1", "WB-260001", EXPIRES);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260001", token, EXPIRES), true);
  assert.equal(verifyOrderStateAccess("order-2", "WB-260001", token, EXPIRES), false);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260002", token, EXPIRES), false);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260001", token, "2026-12-17T16:00:00.000Z"), false);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260001", token.slice(1), EXPIRES), false);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260001", "g".repeat(64), EXPIRES), false);
});

test("bank-transfer and confirmation tokens cannot be swapped", () => {
  const transfer = issueOrderPaymentAccess("order-1", "WB-260001", EXPIRES);
  const state = issueOrderStateAccess("order-1", "WB-260001", EXPIRES);
  assert.notEqual(transfer, state);
  assert.equal(verifyOrderPaymentAccess("order-1", "WB-260001", state, EXPIRES), false);
  assert.equal(verifyOrderStateAccess("order-1", "WB-260001", transfer, EXPIRES), false);
});

test("confirmation URL keeps the token in the fragment, not the query string", () => {
  const token = issueOrderStateAccess("order-1", "WB-260001", EXPIRES);
  const url = new URL(
    buildOrderConfirmedUrl("https://wendys.example", "WB-260001", token, EXPIRES),
  );
  assert.equal(url.pathname, "/order-confirmed");
  assert.equal(url.searchParams.get("ref"), "WB-260001");
  assert.equal(url.searchParams.has("access"), false);
  assert.equal(url.searchParams.has("expires"), false);
  assert.equal(url.search.includes(token), false);
  const hash = new URLSearchParams(url.hash.slice(1));
  assert.equal(hash.get("access"), token);
  assert.equal(hash.get("expires"), EXPIRES);
});

test("rate limiter blocks after the failure limit and resets after the window", () => {
  let now = 1_000;
  const limiter = createLookupRateLimiter({ maxFailures: 3, windowMs: 500, now: () => now });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.isLimited("1.2.3.4"), false);
    limiter.recordFailure("1.2.3.4");
  }
  assert.equal(limiter.isLimited("1.2.3.4"), true);
  assert.equal(limiter.isLimited("5.6.7.8"), false);
  now += 501;
  assert.equal(limiter.isLimited("1.2.3.4"), false);
});

test("rate limiter uses the forwarded client address", () => {
  assert.equal(
    lookupClientKey(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" })),
    "203.0.113.9",
  );
  assert.equal(lookupClientKey(new Headers({ "x-real-ip": "198.51.100.4" })), "198.51.100.4");
  assert.equal(lookupClientKey(new Headers()), "unknown");
});

test("migration 22 defines required payment triggers and the pending Stripe index", () => {
  const sql = readFileSync(
    new URL("../deploy/supabase/22-phase0-payment-hardening.sql", import.meta.url),
    "utf8",
  );
  for (const trigger of [
    "orders_set_bank_transfer_payment_link_expiry",
    "orders_require_paid_before_confirmation",
    "orders_enforce_payment_transition",
  ]) {
    assert.match(sql, new RegExp(`CREATE TRIGGER ${trigger}\\b`));
  }
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS order_payments_one_pending_stripe_idx/);
  assert.match(sql, /WHERE provider = 'stripe' AND payment_status = 'pending'/);
  assert.match(sql, /EXECUTE FUNCTION public\.enforce_order_payment_transition\(\)/);
  assert.doesNotMatch(sql, /14-catalogue-policy-reconciliation/);
});
