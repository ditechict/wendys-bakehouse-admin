import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { cardOrderSchema, type CardOrderInput } from "@/lib/order-schemas";

export type { CardOrderInput };

/** Whether the card option should appear at checkout. */
export const cardPaymentsEnabled = createServerFn({ method: "GET" }).handler(async () => ({
  enabled: Boolean(process.env["STRIPE_SECRET_KEY"] && process.env["STRIPE_WEBHOOK_SECRET"]),
}));

/**
 * Creates the order in a pending state, then a Stripe Checkout Session for the
 * server-computed amount due. The browser only receives a redirect URL, so it
 * can never influence what is charged.
 */
export const startCardPayment = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => cardOrderSchema.parse(data))
  .handler(async ({ data }) => {
    const secret = process.env["STRIPE_SECRET_KEY"];
    const webhookSecret = process.env["STRIPE_WEBHOOK_SECRET"];
    if (!secret || !webhookSecret) {
      throw new Error("Card payments are not switched on yet.");
    }

    const { createPricedOrder } = await import("@/lib/order-create.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { default: Stripe } = await import("stripe");

    const { id, reference, cart } = await createPricedOrder(data, {
      checkout_method: "card",
      payment_provider: "stripe",
      payment_status: "pending",
    });

    const stripe = new Stripe(secret, { httpClient: Stripe.createFetchHttpClient() });
    let sessionId: string | null = null;

    try {
      if (cart.due_now_cents < 100) {
        throw new Error("That amount is too small to charge by card.");
      }

      const origin = new URL(getRequest().url).origin;
      const { issueOrderStateAccess, buildOrderConfirmedUrl, ORDER_STATE_ACCESS_TTL_MS } =
        await import("@/lib/order-access.server");
      const stateExpiresAt = new Date(Date.now() + ORDER_STATE_ACCESS_TTL_MS).toISOString();
      const stateAccess = issueOrderStateAccess(id, reference, stateExpiresAt);
      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          payment_method_types: ["card"],
          client_reference_id: reference,
          metadata: { order_id: id, reference, payment_stage: "initial" },
          payment_intent_data: { metadata: { order_id: id, reference, payment_stage: "initial" } },
          ...(data.email ? { customer_email: data.email } : {}),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "cad",
                unit_amount: cart.due_now_cents,
                product_data: {
                  name:
                    cart.balance_cents > 0
                      ? `Wendy's Bakehouse order ${reference} - amount due now`
                      : `Wendy's Bakehouse order ${reference}`,
                },
              },
            },
          ],
          success_url: buildOrderConfirmedUrl(origin, reference, stateAccess, stateExpiresAt),
          cancel_url: `${origin}/checkout?cancelled=${reference}`,
        },
        { idempotencyKey: `order-${id}` },
      );
      sessionId = session.id;

      if (!session.url) throw new Error("Stripe did not return a checkout URL.");

      const { data: linked, error: linkError } = await supabaseAdmin
        .from("orders")
        .update({ stripe_session_id: session.id })
        .eq("id", id)
        .eq("payment_status", "pending")
        .select("id")
        .maybeSingle();
      if (linkError || !linked) throw new Error("Could not link the Stripe session to the order.");

      return { reference, url: session.url, dueNowCents: cart.due_now_cents };
    } catch (error) {
      if (sessionId) {
        try {
          await stripe.checkout.sessions.expire(sessionId);
        } catch (expireError) {
          console.error("stripe session cleanup failed", { orderId: id, sessionId, expireError });
        }
      }

      // The order stays on record as failed rather than silently disappearing.
      const { data: failed, error: cleanupError } = await supabaseAdmin
        .from("orders")
        .update({ payment_status: "failed" })
        .eq("id", id)
        .eq("payment_status", "pending")
        .select("id")
        .maybeSingle();
      if (cleanupError || !failed) {
        console.error("stripe order cleanup failed", { orderId: id, cleanupError });
      }
      console.error("stripe session create failed", { orderId: id, error });
      throw new Error("We could not open the card payment page. Please try again.");
    }
  });
