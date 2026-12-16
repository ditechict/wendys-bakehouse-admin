import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { z } from "zod";
import { PageHeader, Section } from "@/components/site/Bits";
import { getOrderPaymentState } from "@/lib/orders.functions";
import { formatMoney } from "@/lib/shop";

const TITLE = "Payment received — Wendy's Bakehouse";
const DESC = "Your card payment is confirmed and your order is in the book.";

export const Route = createFileRoute("/order-confirmed")({
  validateSearch: z.object({ ref: z.string().trim().max(40).optional() }),
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESC },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESC },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: OrderConfirmedPage,
});

type ConfirmationAccess = { access: string; expiresAt: string };

/** The security token travels in the URL fragment, never in the query string. */
function readConfirmationAccess(): ConfirmationAccess | null {
  if (typeof window === "undefined") return null;
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const access = hash.get("access");
  const expiresAt = hash.get("expires");
  if (!access || !/^[a-f0-9]{64}$/.test(access) || !expiresAt) return null;
  return { access, expiresAt };
}

function OrderConfirmedPage() {
  const { ref } = Route.useSearch();
  const lookup = useServerFn(getOrderPaymentState);
  const [access, setAccess] = useState<ConfirmationAccess | null>(null);
  const [accessReady, setAccessReady] = useState(false);

  useEffect(() => {
    setAccess(readConfirmationAccess());
    setAccessReady(true);
  }, []);

  const { data, error } = useQuery({
    queryKey: ["order-payment-state", ref, access?.access, access?.expiresAt],
    enabled: Boolean(ref && access),
    queryFn: () =>
      lookup({ data: { reference: ref!, access: access!.access, expiresAt: access!.expiresAt } }),
    retry: false,
    // Stripe's confirmation usually lands within a second or two of the return trip.
    refetchInterval: (query) =>
      query.state.data?.found && query.state.data.payment_status === "pending" ? 2000 : false,
  });

  const paid = data?.found && data.payment_status === "paid";
  const partiallyPaid = data?.found && data.payment_status === "partially_paid";
  const failed = data?.found && data.payment_status === "failed";
  const refunded = data?.found && data.payment_status === "refunded";
  const missingAccess = accessReady && (!ref || !access);
  const waiting = !missingAccess && !error && (!data || (data.found && data.payment_status === "pending"));

  return (
    <>
      <PageHeader
        eyebrow={ref ? `Order ${ref}` : "Order"}
        title={
          paid
            ? "Payment received. Thank you."
            : partiallyPaid
              ? "Deposit received. Thank you."
            : failed
              ? "Payment unsuccessful."
              : refunded
                ? "Payment refunded."
                : "Confirming your payment…"
        }
        lead={
          paid
            ? "Your order is in the book and Wendy has been notified."
            : partiallyPaid
              ? "Your deposit is confirmed. The remaining balance is due before pickup or delivery."
            : failed
              ? "Stripe could not complete the charge and nothing was taken. You can try again at checkout."
              : refunded
                ? "Your payment was returned. If that looks wrong, message Wendy on WhatsApp."
                : "This page updates itself as soon as your bank confirms the charge."
        }
      />
      <Section>
        <div className="max-w-[70ch] space-y-6">
          {(paid || partiallyPaid) && data.found && (
            <div className="border-t border-border pt-5">
              <h2 className="font-display text-xl">Paid to date {formatMoney(data.amount_paid_cents)}</h2>
              {data.balance_cents > 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  The remaining {formatMoney(data.balance_cents)} is
                  due before pickup or delivery.
                </p>
              ) : (
                <p className="mt-2 text-sm text-muted-foreground">
                  Your order is paid in full — nothing more to send.
                </p>
              )}
            </div>
          )}

          {waiting && (
            <p className="text-sm text-muted-foreground">
              Hang on a moment. You can safely leave this page — your payment is recorded either
              way, and Wendy will be in touch about your date.
            </p>
          )}

          {missingAccess && (
            <p className="text-sm text-muted-foreground">
              This confirmation link is missing its security code or it has expired. If you paid by
              card, your order is still recorded. Message Wendy on WhatsApp with your reference.
            </p>
          )}

          {error && (
            <p className="text-sm text-muted-foreground">
              We could not check your payment status right now. Please refresh the page in a moment.
            </p>
          )}

          {data?.found && data.payment_status === "expired" && (
            <p className="text-sm text-muted-foreground">
              That payment page timed out and nothing was charged. You can place the order again.
            </p>
          )}

          {data && !data.found && (
            <p className="text-sm text-muted-foreground">
              We could not find that order reference. If you were charged, message Wendy on WhatsApp
              with your reference and it will be sorted straight away.
            </p>
          )}

          <div className="border-t border-border pt-5">
            <h2 className="font-display text-xl">Collection in Etobicoke</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              The pickup address is released once your order is confirmed.
            </p>
          </div>
        </div>

        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            to="/menu"
            search={{}}
            className="rounded-sm bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
          >
            Back to cakes &amp; treats
          </Link>
          <Link
            to="/policies"
            className="rounded-sm border border-input px-5 py-3 text-sm font-semibold"
          >
            Policies &amp; contact
          </Link>
        </div>
      </Section>
    </>
  );
}
