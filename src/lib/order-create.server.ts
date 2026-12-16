import type { OrderCoreInput } from "./order-schemas";
import type { PaymentStatus } from "./order-status";
import { priceCart, PricingError, leadTimeDays, type PricedCart } from "./pricing.server";

/**
 * Single server-side path that prices a basket and writes the order.
 * Every checkout method (WhatsApp, bank transfer, card) goes through here, so
 * money is calculated in exactly one place and the browser can never influence it.
 */

export type OrderMeta = {
  checkout_method: "whatsapp" | "bank_transfer" | "card";
  payment_provider: string;
  payment_status: PaymentStatus;
  payer_name?: string | null;
  transfer_reference?: string | null;
  transfer_date?: string | null;
};

export type CreatedOrder = {
  id: string;
  reference: string;
  cart: PricedCart;
  lines: ReturnType<typeof toLines>;
  paymentLinkExpiresAt: string | null;
};

function daysBetween(fromISO: string, toISO: string): number {
  const a = Date.parse(`${fromISO}T00:00:00Z`);
  const b = Date.parse(`${toISO}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

function toLines(cart: PricedCart) {
  return cart.lines.map((l) => {
    const partial = l.payment_rule === "deposit" && l.line_due_now_cents < l.line_total_cents;
    return {
      product_id: l.product_id,
      product_slug: l.product_slug,
      name: l.name,
      quantity: l.quantity,
      unit_price_cents: l.unit_total_cents,
      deposit_cents: partial ? l.deposit_cents : null,
      deposit_percent: partial ? l.deposit_percent : null,
      pricing_mode: partial ? "deposit" : "fixed",
      payment_rule: partial ? ("deposit" as const) : ("full" as const),
      pack_size: l.pack_size,
      options: l.options,
      options_snapshot: l.options_snapshot,
      base_price_cents: l.base_price_cents,
      options_total_cents: l.options_total_cents,
      line_total_cents: l.line_total_cents,
      line_due_now_cents: l.line_due_now_cents,
      notes: l.notes,
      design_specification: l.design_specification ?? null,
    };
  });
}

export async function priceOrderBasket(data: OrderCoreInput): Promise<PricedCart> {
  let cart: PricedCart;
  try {
    cart = await priceCart(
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
  } catch (error) {
    throw new Error(
      error instanceof PricingError
        ? error.message
        : "We could not price your basket. Please try again.",
    );
  }

  // Lead time is enforced server-side from the product records.
  if (data.pickup_date) {
    const today = new Date().toISOString().slice(0, 10);
    const notice = daysBetween(today, data.pickup_date);
    if (notice < 0) throw new Error("Please choose a collection date in the future.");
    const required = Math.max(
      0,
      ...cart.lines.map((line) =>
        line.options_snapshot.some((choice) => choice.choice_key === "rush-under-48-hours")
          ? 1
          : leadTimeDays(line.lead_time),
      ),
    );
    if (notice < required) {
      throw new Error(
        `Those items need at least ${required} day${required === 1 ? "" : "s"} notice. Please pick a later date.`,
      );
    }
  }

  return cart;
}

export async function createPricedOrder(
  data: OrderCoreInput,
  meta: OrderMeta,
): Promise<CreatedOrder> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const cart = await priceOrderBasket(data);
  // Customer inspiration uploads are private. Verify each attached object
  // exists, stays within the size limit, and matches its declared image type.
  for (const item of data.items) {
    const path = item.design_specification?.reference_image_path;
    if (!path) continue;
    if (!/^[a-f0-9-]{36}\.(?:jpg|png|webp|heic)$/i.test(path)) {
      throw new Error("The cake inspiration image reference is invalid. Please upload it again.");
    }
    const extension = path.split(".").pop()?.toLowerCase();
    const mime = extension === "jpg" ? "image/jpeg"
      : extension === "png" ? "image/png"
      : extension === "webp" ? "image/webp"
      : extension === "heic" ? "image/heic" : null;
    if (!mime) throw new Error("The cake inspiration image format is not supported.");
    const bucket = supabaseAdmin.storage.from("customer-design-references");
    const { data: image, error } = await bucket.download(path);
    if (error || !image || image.size === 0 || image.size > 5 * 1024 * 1024) {
      throw new Error("The cake inspiration image could not be verified. Please upload it again.");
    }
    const header = new Uint8Array(await image.slice(0, 64).arrayBuffer());
    const { matchesReceiptImage } = await import("@/lib/transfer-receipt.server");
    if (image.type !== mime || !matchesReceiptImage(header, mime as "image/jpeg" | "image/png" | "image/webp" | "image/heic")) {
      await bucket.remove([path]);
      throw new Error("The cake inspiration image is invalid. Please upload a JPG, PNG, WebP or HEIC image.");
    }
  }

  const lines = toLines(cart);

  const reference = `WB-${new Date().getFullYear().toString().slice(2)}${Math.floor(
    100000 + Math.random() * 900000,
  )}`;

  const { data: created, error } = await supabaseAdmin.rpc("create_order", {
    _order: {
      reference,
      customer_name: data.customer_name,
      email: data.email || null,
      phone: data.phone,
      pickup_date: data.pickup_date || null,
      pickup_window: data.pickup_window || null,
      fulfilment: data.fulfilment,
      delivery_area: data.delivery_area || null,
      occasion: data.occasion || null,
      notes: data.notes || null,
      allergies: data.allergies || null,
      heard_from: data.heard_from || null,
      subtotal_cents: cart.subtotal_cents,
      due_now_cents: cart.due_now_cents,
      delivery_fee_cents: cart.delivery.fee_cents,
      total_cents: cart.total_cents,
      // No money is considered received until the payment ledger confirms it.
      // The full order remains outstanding while the initial deposit is pending.
      balance_cents: cart.total_cents,
      delivery_postal_code: cart.delivery.postal_code,
      delivery_snapshot: cart.delivery,
      deposit_percent: cart.payment_choice === "deposit" ? 70 : null,
      has_quote_items: false,
      status: "new",
      checkout_method: meta.checkout_method,
      payer_name: meta.payer_name || null,
      transfer_reference: meta.transfer_reference || null,
      transfer_date: meta.transfer_date || null,
      payment_provider: meta.payment_provider,
      payment_status: meta.payment_status,
    },
    _items: lines,
  });

  const order = Array.isArray(created) ? created[0] : created;
  if (error) {
    // Keep customer/order payloads out of logs; retain the database error code
    // and bounded diagnostic message so checkout failures can be investigated.
    console.error("[checkout:create_order] Supabase RPC failed", {
      code: error.code,
      message: String(error.message ?? "Unknown database error").slice(0, 400),
    });
    throw new Error("We could not save your order. Please try again.");
  }
  if (!order) {
    console.error("[checkout:create_order] Supabase RPC returned no order row");
    throw new Error("We could not save your order. Please try again.");
  }

  let paymentLinkExpiresAt: string | null = null;
  if (meta.checkout_method === "bank_transfer") {
    // The payment-link expiry is normally set by the DB trigger
    // (migration 13/22, set_bank_transfer_payment_link_expiry). Read it back;
    // if the trigger did not fire (or the column is still null for any reason),
    // set it explicitly so checkout never breaks on a missing deadline.
    let expiry: { payment_link_expires_at: string | null } | null = null;
    const { data: fetched, error: fetchError } = await supabaseAdmin
      .from("orders")
      .select("payment_link_expires_at")
      .eq("id", order.id)
      .single();
    if (fetchError) {
      throw new Error("Your order was saved, but its secure payment deadline could not be confirmed. Contact Wendy with your order reference.");
    }
    expiry = fetched;
    if (!expiry?.payment_link_expires_at) {
      const fallbackExpiresAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
      const { data: updated, error: updateError } = await supabaseAdmin
        .from("orders")
        .update({ payment_link_expires_at: fallbackExpiresAt })
        .eq("id", order.id)
        .is("payment_link_expires_at", null)
        .select("payment_link_expires_at")
        .single();
      if (updateError || !updated?.payment_link_expires_at) {
        throw new Error("Your order was saved, but its secure payment deadline could not be confirmed. Contact Wendy with your order reference.");
      }
      expiry = updated;
    }
    paymentLinkExpiresAt = expiry.payment_link_expires_at;
  }

  return { id: order.id, reference: order.reference, cart, lines, paymentLinkExpiresAt };
}