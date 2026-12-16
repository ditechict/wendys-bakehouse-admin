import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppDatabase } from "@/lib/database.types";
import {
  itemSchema,
  orderSchema,
  MAX_TRANSFER_RECEIPT_BYTES,
  PAYMENT_SLIPS_BUCKET,
  TRANSFER_RECEIPT_TYPES,
  type PlaceOrderInput,
} from "@/lib/order-schemas";

export type { PlaceOrderInput };

async function adminDb(): Promise<SupabaseClient<AppDatabase>> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as SupabaseClient<AppDatabase>;
}



export const placeOrder = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => orderSchema.parse(data))
  .handler(async ({ data }) => {
    const { createPricedOrder } = await import("@/lib/order-create.server");

    const isTransfer = data.checkout_method === "bank_transfer";

    // Every price, and the delivery fee, is recalculated server-side from
    // current rows; order + items are written in one database transaction.
    const { id, reference, cart, lines, paymentLinkExpiresAt } = await createPricedOrder(data, {
      checkout_method: data.checkout_method,
      payment_provider: isTransfer ? "bank_transfer" : "whatsapp",
      payment_status: "not_paid",
    });

    return {
      reference,
      dueNowCents: cart.due_now_cents,
      subtotalCents: cart.subtotal_cents,
      deliveryFeeCents: cart.delivery.fee_cents,
      totalCents: cart.total_cents,
      balanceCents: cart.balance_cents,
      hasQuoteItems: false,
      slipUploaded: false,
      ...(isTransfer
        ? {
            paymentLinkExpiresAt,
            paymentAccess: paymentLinkExpiresAt
              ? (await import("@/lib/order-access.server")).issueOrderPaymentAccess(
                  id,
                  reference,
                  paymentLinkExpiresAt,
                )
              : null,
          }
        : {}),
      lines: lines.map((l) => ({
        name: l.name,
        quantity: l.quantity,
        pricing_mode: l.pricing_mode,
        payment_rule: l.payment_rule,
        unit_price_cents: l.unit_price_cents,
        line_total_cents: l.line_total_cents,
        line_due_now_cents: l.line_due_now_cents,
        deposit_cents: l.deposit_cents,
        deposit_percent: l.deposit_percent,
        options: l.options,
        design_specification: l.design_specification,
      })),
    };
  });

/**
 * Authoritative checkout preview. The browser never computes money; it asks
 * here and renders exactly what comes back.
 */
export const previewCart = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) =>
    z
      .object({
        fulfilment: z.enum(["pickup", "delivery"]),
        payment_choice: z.enum(["full", "deposit"]).default("deposit"),
        delivery_postal_code: z.string().trim().max(12).optional(),
        items: z.array(itemSchema).min(1).max(30),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { priceCart, PricingError } = await import("@/lib/pricing.server");
    try {
      const cart = await priceCart(
        data.items.map((i) => ({
          slug: i.slug,
          quantity: i.quantity,
          choices: i.choices,
          notes: i.notes ?? null,
          ...(i.design_specification ? { design_specification: i.design_specification } : {}),
        })),
        data.fulfilment,
        data.delivery_postal_code ?? null,
        data.payment_choice,
      );
      return { ok: true as const, cart };
    } catch (error) {
      return {
        ok: false as const,
        message:
          error instanceof PricingError
            ? error.message
            : "We could not work out your total. Please try again.",
      };
    }
  });

/**
 * Public payment lookup used by the card confirmation page. Financial fields
 * are returned only for a valid, unexpired token from the confirmation link.
 * The token arrives in the URL fragment, not the query string.
 */
export const getOrderPaymentState = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) =>
    z
      .object({
        reference: z.string().trim().min(4).max(40),
        access: z.string().max(128).optional(),
        expiresAt: z.string().max(64).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { verifyOrderStateAccess } = await import("@/lib/order-access.server");
    const { orderLookupRateLimiter, lookupClientKey } = await import(
      "@/lib/order-lookup-rate-limit.server"
    );
    let clientKey = "unknown";
    try {
      clientKey = lookupClientKey(getRequest().headers);
    } catch {
      // Fall back to a shared key if the request is unavailable.
    }
    if (orderLookupRateLimiter.isLimited(clientKey)) {
      throw new Error("Too many lookup attempts. Please wait a few minutes and try again.");
    }
    const rejectLookup = () => {
      orderLookupRateLimiter.recordFailure(clientKey);
      return { found: false as const };
    };

    const { access, expiresAt } = data;
    if (
      !access ||
      !/^[a-f0-9]{64}$/.test(access) ||
      !expiresAt ||
      !Number.isFinite(Date.parse(expiresAt)) ||
      Date.parse(expiresAt) <= Date.now()
    ) {
      return rejectLookup();
    }

    const supabaseAdmin = await adminDb();
    const { data: order } = await supabaseAdmin
      .from("orders")
      .select("id, reference, payment_status, due_now_cents, balance_cents, total_cents, amount_paid_cents")
      .eq("reference", data.reference)
      .maybeSingle();
    if (
      !order ||
      !verifyOrderStateAccess(order.id, order.reference, access, expiresAt)
    ) {
      return rejectLookup();
    }
    return {
      found: true as const,
      reference: order.reference,
      payment_status: order.payment_status,
      due_now_cents: order.due_now_cents,
      balance_cents: order.balance_cents,
      total_cents: order.total_cents,
      amount_paid_cents: order.amount_paid_cents,
    };
  });

/** Read bank details only for a committed transfer order with its bearer access key. */
export const getTransferPayment = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) =>
    z.object({
      reference: z.string().trim().min(4).max(40),
      access: z.string().regex(/^[a-f0-9]{64}$/),
    }).parse(input),
  )
  .handler(async ({ data }) => {
    const supabaseAdmin = await adminDb();
    const { verifyOrderPaymentAccess } = await import("@/lib/order-access.server");
    const { data: order } = await supabaseAdmin
      .from("orders")
      .select("id, reference, checkout_method, payment_status, status, total_cents, due_now_cents, balance_cents, amount_paid_cents, slip_path, payment_link_expires_at")
      .eq("reference", data.reference)
      .maybeSingle();
    if (!order || order.checkout_method !== "bank_transfer" ||
        !order.payment_link_expires_at ||
        !verifyOrderPaymentAccess(order.id, order.reference, data.access, order.payment_link_expires_at)) {
      throw new Error("This payment link is invalid. Please use the link from your order confirmation.");
    }
    const canPay = ["not_paid", "partially_paid"].includes(order.payment_status);
    const expired = canPay && Date.parse(order.payment_link_expires_at) <= Date.now();
    let bank: {
      bank_account_name: string;
      bank_account_number: string;
      bank_name: string;
      bank_note: string | null;
    } | null = null;
    if (canPay && !expired) {
      const { data: settings, error } = await supabaseAdmin
        .from("settings")
        .select("bank_account_name, bank_account_number, bank_name, bank_note")
        .limit(1)
        .maybeSingle();
      if (error || !settings?.bank_account_number) {
        throw new Error("Bank transfer details are currently unavailable. Please contact the bakery.");
      }
      bank = settings;
    }
    return {
      reference: order.reference,
      paymentStatus: order.payment_status,
      cancelled: order.status === "cancelled",
      expiresAt: order.payment_link_expires_at,
      expired,
      bank,
      totalCents: order.total_cents,
      dueNowCents: order.amount_paid_cents > 0 ? order.balance_cents : order.due_now_cents,
      balanceCents: order.balance_cents,
      slipUploaded: Boolean(order.slip_path),
    };
  });

const cakeReferenceUploadSchema = z.object({
  uploadId: z.string().uuid(),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp", "image/heic"]),
  size: z.number().int().positive().max(5 * 1024 * 1024),
});

/** Issue a one-file, short-lived upload capability for a private cake reference. */
export const prepareCakeReferenceUpload = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => cakeReferenceUploadSchema.parse(input))
  .handler(async ({ data }) => {
    const supabaseAdmin = await adminDb();
    const extension = ({
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/heic": "heic",
    } as const)[data.contentType];
    const path = `${data.uploadId}.${extension}`;
    const { data: upload, error } = await supabaseAdmin.storage
      .from("customer-design-references")
      .createSignedUploadUrl(path, { upsert: false });
    if (error || !upload) throw new Error("Could not prepare your inspiration image. Please try again.");
    return { path, token: upload.token };
  });

const receiptUploadSchema = z.object({
  reference: z.string().trim().min(4).max(40),
  access: z.string().regex(/^[a-f0-9]{64}$/),
  uploadId: z.string().uuid(),
  contentType: z.enum(TRANSFER_RECEIPT_TYPES),
});

export const prepareTransferReceipt = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => receiptUploadSchema.extend({
    size: z.number().int().positive().max(MAX_TRANSFER_RECEIPT_BYTES),
  }).parse(input))
  .handler(async ({ data }) => {
    const { receiptTarget } = await import("@/lib/transfer-receipt.server");
    const supabaseAdmin = await adminDb();
    const { path, alreadySubmitted } = await receiptTarget(data);
    if (alreadySubmitted) return { state: "confirmed" as const };

    const bucket = supabaseAdmin.storage.from(PAYMENT_SLIPS_BUCKET);
    const { data: exists } = await bucket.exists(path);
    if (exists) return { state: "uploaded" as const };

    const { data: upload, error } = await bucket.createSignedUploadUrl(path, { upsert: false });
    if (error || !upload) throw new Error("Could not start the receipt upload. Please try again.");
    return { state: "ready" as const, path, token: upload.token };
  });

export const submitTransferReceipt = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => receiptUploadSchema.extend({
    payer_name: z.string().trim().min(1).max(100),
    transfer_reference: z.string().trim().max(80).optional(),
    transfer_date: z.string().date().optional(),
  }).parse(input))
  .handler(async ({ data }) => {
    const { receiptTarget, matchesReceiptImage } = await import("@/lib/transfer-receipt.server");
    const supabaseAdmin = await adminDb();
    const { order, path, alreadySubmitted } = await receiptTarget(data);
    if (alreadySubmitted) return { ok: true as const, reference: order.reference };

    const bucket = supabaseAdmin.storage.from(PAYMENT_SLIPS_BUCKET);
    const { data: file, error: downloadError } = await bucket.download(path);
    if (downloadError || !file) {
      throw new Error("Could not find the uploaded receipt. Please try again.");
    }
    const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    if (
      file.size === 0 || file.size > MAX_TRANSFER_RECEIPT_BYTES ||
      file.type !== data.contentType || !matchesReceiptImage(header, data.contentType)
    ) {
      await bucket.remove([path]);
      throw new Error("The receipt must be a JPG, PNG, WebP or HEIC image up to 15 MB.");
    }

    const { data: updated, error: updateError } = await supabaseAdmin
      .from("orders")
      .update({
        slip_path: path,
        payer_name: data.payer_name,
        transfer_reference: data.transfer_reference || null,
        transfer_date: data.transfer_date || null,
        payment_status: "pending_verification",
      })
      .eq("id", order.id)
      .in("payment_status", ["not_paid", "partially_paid"])
      .neq("status", "cancelled")
      .is("slip_path", null)
      .select("id")
      .maybeSingle();

    if (updateError) throw new Error("Could not confirm the receipt. Please try again.");
    if (!updated) {
      const result = await supabaseAdmin.from("orders").select("slip_path").eq("id", order.id).single();
      if (result.data?.slip_path === path) return { ok: true as const, reference: order.reference };
      if (result.data) await bucket.remove([path]);
      throw new Error("Payment status changed. Please refresh your order before retrying.");
    }
    return { ok: true as const, reference: order.reference };
  });
