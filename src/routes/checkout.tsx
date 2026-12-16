import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery } from "@tanstack/react-query";
import { MessageCircle, Landmark, CreditCard } from "lucide-react";
import { toast } from "sonner";
import { PageHeader, Section } from "@/components/site/Bits";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCart } from "@/lib/cart";
import {
  catalogQueryOptions,
  formatMoney,
  FALLBACK_SETTINGS,
} from "@/lib/shop";
import { placeOrder, previewCart, type PlaceOrderInput } from "@/lib/orders.functions";
import { cardPaymentsEnabled, startCardPayment } from "@/lib/payments.functions";

type PayMethod = "whatsapp" | "bank_transfer" | "card";

const TITLE = "Checkout — Wendy's Bakehouse, Cakes in Toronto";
const DESC =
  "Confirm your order over WhatsApp or by bank transfer, for collection in Etobicoke, Toronto.";

export const Route = createFileRoute("/checkout")({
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
  component: CheckoutPage,
});

function minDate() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

type Receipt = {
  reference: string;
  totalCents: number;
  dueNowCents: number;
  balanceCents: number;
  method: PayMethod;
  waLink: string;
  slipUploaded: boolean;
};

type SubmittedOrder = {
  reference: string;
  totalCents: number;
  dueNowCents: number;
  balanceCents: number;
  deliveryFeeCents: number;
  lines: {
    name: string;
    quantity: number;
    payment_rule: "full" | "deposit";
    line_total_cents: number;
    line_due_now_cents: number;
    deposit_percent: number | null;
    deposit_cents: number | null;
    options: Record<string, string>;
    design_specification?: {
      mode: "build" | "recreate";
      design_reference_slug?: string | undefined;
      colour_specification?: string | undefined;
      decoration_character?: string | undefined;
      occasion_theme?: string | undefined;
      design_description?: string | undefined;
      reference_image_path?: string | undefined;
    } | null;
  }[];
};

function CheckoutPage() {
  const { items, clear } = useCart();
  const submitOrder = useServerFn(placeOrder);
  const payByCard = useServerFn(startCardPayment);
  const checkCard = useServerFn(cardPaymentsEnabled);
  const { data: catalog } = useQuery(catalogQueryOptions);
  const settings = catalog?.settings ?? FALLBACK_SETTINGS;
  const { data: cardState } = useQuery({
    queryKey: ["card-payments-enabled"],
    queryFn: () => checkCard({}),
    staleTime: 5 * 60 * 1000,
  });
  const cardEnabled = cardState?.enabled === true;

  const [method, setMethod] = useState<PayMethod>("whatsapp");
  const [paymentChoice, setPaymentChoice] = useState<"full" | "deposit">("deposit");
  const [busy, setBusy] = useState(false);
  const [policiesAccepted, setPoliciesAccepted] = useState(false);
  const [showOptionalDetails, setShowOptionalDetails] = useState(false);
  const [done, setDone] = useState<Receipt | null>(null);
  const [form, setForm] = useState({
    customer_name: "",
    phone: "",
    email: "",
    pickup_date: "",
    pickup_window: "Flexible",
    fulfilment: "pickup" as "pickup" | "delivery",
    delivery_area: "",
    delivery_postal_code: "",
    notes: "",
    allergies: "",
  });

  const set = (k: keyof typeof form, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const preview = useServerFn(previewCart);
  const cartRequest = items.map((i) => ({
    slug: i.slug,
    quantity: i.quantity,
    choices: i.choices ?? [],
    notes: i.notes,
    design_specification: i.design_specification,
  }));
  const postal = form.delivery_postal_code.trim();
  const { data: quote, isFetching: quoting } = useQuery({
    queryKey: ["checkout-total", cartRequest, form.fulfilment, postal, paymentChoice],
    enabled: items.length > 0 && (form.fulfilment === "pickup" || postal.length >= 3),
    queryFn: () =>
      preview({
        data: {
          fulfilment: form.fulfilment,
          payment_choice: paymentChoice,
          ...(postal ? { delivery_postal_code: postal } : {}),
          items: cartRequest,
        },
      }),
  });
  const totals = quote?.ok ? quote.cart : null;

  function buildWhatsAppLink(order: SubmittedOrder) {
    const lines = order.lines.map((line) => {
      const opts = Object.entries(line.options)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      const deposit =
        line.payment_rule === "deposit"
          ? `; ${line.deposit_percent ?? 70}% deposit ${formatMoney(line.line_due_now_cents)} due now`
          : "";
      const spec = line.design_specification;
      const designDetails = spec
        ? [
            spec.mode === "recreate" ? "Recreate request" : "Build your cake",
            spec.design_reference_slug ? `Reference: ${spec.design_reference_slug}` : "",
            spec.colour_specification ? `Colours: ${spec.colour_specification}` : "",
            spec.decoration_character ? `Character: ${spec.decoration_character}` : "",
            spec.occasion_theme ? `Theme: ${spec.occasion_theme}` : "",
            spec.design_description ? `Design description: ${spec.design_description}` : "",
            spec.reference_image_path ? "Customer inspiration image attached (private admin access)." : "",
          ].filter(Boolean).join("; ")
        : "";
      return `• ${line.quantity} × ${line.name}${opts ? ` (${opts})` : ""} — ${formatMoney(line.line_total_cents)}${deposit}${designDetails ? `\n  ${designDetails}` : ""}`;
    });
    const body = [
      `Hi Wendy, here is my order ${order.reference}.`,
      "",
      ...lines,
      "",
      `Order total: ${formatMoney(order.totalCents)}`,
      `Due now: ${formatMoney(order.dueNowCents)}`,
      order.balanceCents > 0
        ? `Balance due before pickup or delivery: ${formatMoney(order.balanceCents)}`
        : "No remaining balance after the due-now payment.",
      order.deliveryFeeCents > 0
        ? `Delivery fee (paid in full): ${formatMoney(order.deliveryFeeCents)}`
        : "",
      `Name: ${form.customer_name}`,
      `Phone: ${form.phone}`,
      form.pickup_date ? `Date needed: ${form.pickup_date} (${form.pickup_window})` : "",
      form.fulfilment === "delivery"
        ? `Delivery to: ${form.delivery_area || "to confirm"}, ${form.delivery_postal_code}`
        : "Pickup in Etobicoke",
      form.notes ? `Notes: ${form.notes}` : "",
      form.allergies ? `Allergies: ${form.allergies}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const digits = settings.whatsapp_number.replace(/\D/g, "");
    return `https://wa.me/${digits}?text=${encodeURIComponent(body)}`;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!policiesAccepted) {
      toast.error("Read and accept the ordering policies before placing your order.");
      return;
    }

    if (!form.pickup_date) {
      toast.error("Please choose the date you need your order.");
      return;
    }
    if (form.fulfilment === "delivery" && (!form.delivery_area.trim() || !form.delivery_postal_code.trim())) {
      toast.error("Enter your delivery address and postal code.");
      return;
    }

    setBusy(true);
    try {
      const core = {
        customer_name: form.customer_name,
        phone: form.phone,
        email: form.email || undefined,
        policies_accepted: policiesAccepted,
        payment_choice: paymentChoice,
        pickup_date: form.pickup_date,
        pickup_window: form.pickup_window,
        fulfilment: form.fulfilment,
        delivery_area: form.fulfilment === "delivery" ? form.delivery_area : undefined,
        delivery_postal_code:
          form.fulfilment === "delivery" ? form.delivery_postal_code.trim() : undefined,
        notes: form.notes || undefined,
        allergies: form.allergies || undefined,
        items: items.map((i) => ({
          slug: i.slug,
          quantity: i.quantity,
          choices: i.choices ?? [],
          notes: i.notes,
          design_specification: i.design_specification,
        })),
      };

      if (method === "card") {
        // The amount is worked out on the server; we only follow its redirect.
        const session = await payByCard({ data: core });
        clear();
        window.location.assign(session.url);
        return;
      }

      const payload: PlaceOrderInput = {
        ...core,
        checkout_method: method,
      };

      const result = await submitOrder({ data: payload });

      const waLink = buildWhatsAppLink(result);
      if (method === "bank_transfer") {
        if (!result.paymentAccess) throw new Error("Order saved, but the secure payment link could not be created. Please contact the bakery with your order reference.");
        // Fragment keeps the access capability out of server logs and referrer headers.
        const destination = `/pay-order?reference=${encodeURIComponent(result.reference)}#access=${encodeURIComponent(result.paymentAccess)}`;
        clear();
        window.location.assign(destination);
        return;
      }
      clear();
      setDone({
        reference: result.reference,
        totalCents: result.totalCents,
        dueNowCents: result.dueNowCents,
        balanceCents: result.balanceCents,
        method,
        waLink,
        slipUploaded: result.slipUploaded,
      });
      if (method === "whatsapp") window.open(waLink, "_blank", "noopener");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Something went wrong. Please try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <>
        <PageHeader
          eyebrow={`Order ${done.reference}`}
          title="Order received — payment pending."
          lead="Your date is held once your payment is confirmed. Here is what happens next."
        />
        <Section>
          <ol className="max-w-[70ch] space-y-6">
            <li className="border-t border-border pt-5">
              <h2 className="font-display text-xl">
                {done.method === "whatsapp"
                  ? "Send your receipt on WhatsApp"
                  : "Payment verification"}
              </h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {done.method === "whatsapp"
                  ? "Your itemised receipt is ready to send — tap the button below if the chat did not open."
                  : done.slipUploaded
                    ? "Wendy checks your slip against the account and marks the order paid, usually within a few hours."
                    : "Wendy confirms the transfer against the account and marks the order paid, usually within a few hours."}
              </p>
            </li>
            <li className="border-t border-border pt-5">
              <h2 className="font-display text-xl">Order total {formatMoney(done.totalCents)}</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {formatMoney(done.dueNowCents)} is due now
                {done.balanceCents > 0
                  ? `, with ${formatMoney(done.balanceCents)} due before pickup or delivery.`
                  : ". Your order is paid in full once this payment is verified."}
              </p>
            </li>
            <li className="border-t border-border pt-5">
              <h2 className="font-display text-xl">Collection in Etobicoke</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                The pickup address is released once your order is confirmed.
              </p>
            </li>
          </ol>
          <div className="mt-8 flex flex-wrap gap-3">
            <a
              href={done.waLink}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-2 rounded-sm bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
            >
              <MessageCircle className="h-4 w-4" aria-hidden="true" />
              Send receipt in chat
            </a>
            <Link
              to="/menu"
              search={{}}
              className="rounded-sm border border-input px-5 py-3 text-sm font-semibold"
            >
              Back to the menu
            </Link>
          </div>
        </Section>
      </>
    );
  }

  if (items.length === 0) {
    return (
      <>
        <PageHeader eyebrow="Checkout" title="There is nothing to check out yet." />
        <Section>
          <Link
            to="/menu"
            search={{}}
            className="rounded-sm bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
          >
            Browse the menu
          </Link>
        </Section>
      </>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Checkout"
        title="Just a few details to finish."
        lead="Your selections are saved. Confirm your details and fulfilment date, then choose your payment amount."
      />

      <Section>
        <form className="grid gap-10 md:grid-cols-12" onSubmit={handleSubmit}>
          <div className="space-y-6 md:col-span-7">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="name">Your name</Label>
                <Input
                  id="name"
                  required
                  maxLength={100}
                  value={form.customer_name}
                  onChange={(e) => set("customer_name", e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="phone">Phone</Label>
                <Input
                  id="phone"
                  required
                  maxLength={40}
                  value={form.phone}
                  onChange={(e) => set("phone", e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="email">Email (optional, for order updates)</Label>
              <Input
                id="email"
                type="email"
                maxLength={255}
                value={form.email}
                onChange={(e) => set("email", e.target.value)}
              />
            </div>

            <div className="grid gap-4">
              <div className="space-y-2">
                <Label htmlFor="date">Date you need it *</Label>
                <Input
                  id="date"
                  required
                  type="date"
                  min={minDate()}
                  value={form.pickup_date}
                  onChange={(e) => set("pickup_date", e.target.value)}
                />
              </div>

            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold">Collection</legend>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ["pickup", "Pickup in Etobicoke"],
                    ["delivery", "Delivery to your postal code"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => set("fulfilment", value)}
                    className={`rounded-sm border px-4 py-2.5 text-sm font-medium ${
                      form.fulfilment === value
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-input bg-card"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </fieldset>

            {form.fulfilment === "delivery" && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="postal">Postal code</Label>
                  <Input
                    id="postal"
                    required
                    maxLength={12}
                    placeholder="M9C 1A1"
                    value={form.delivery_postal_code}
                    onChange={(e) => set("delivery_postal_code", e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="area">Street address</Label>
                  <Input
                    id="area"
                    required
                    maxLength={160}
                    value={form.delivery_area}
                    onChange={(e) => set("delivery_area", e.target.value)}
                  />
                </div>
              </div>
            )}

            <div className="rounded-xl border border-border p-4">
              <button
                type="button"
                aria-expanded={showOptionalDetails}
                aria-controls="checkout-optional-details"
                onClick={() => setShowOptionalDetails((open) => !open)}
                className="w-full text-left text-sm font-semibold"
              >
                {showOptionalDetails ? "− Hide optional details" : "+ Add special instructions or allergy information (optional)"}
              </button>
              {showOptionalDetails && (
                <div id="checkout-optional-details" className="mt-4 space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="window">Preferred time (optional)</Label>
                    <select
                      id="window"
                      value={form.pickup_window}
                      onChange={(e) => set("pickup_window", e.target.value)}
                      className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                    >
                      {["Flexible", "Morning", "Afternoon", "Evening"].map((w) => (
                        <option key={w}>{w}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="notes">Special instructions (optional)</Label>
                    <Textarea
                      id="notes"
                      maxLength={1000}
                      placeholder="Only if there is something else we should know"
                      value={form.notes}
                      onChange={(e) => set("notes", e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="allergies">Allergy information (optional)</Label>
                    <Input
                      id="allergies"
                      maxLength={500}
                      value={form.allergies}
                      onChange={(e) => set("allergies", e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Please tell us about allergies before ordering. We cannot guarantee an allergen-free kitchen.
                    </p>
                  </div>
                </div>
              )}
            </div>

            {items.length > 0 && (
              <fieldset className="space-y-3 rounded-[1.5rem] border border-border bg-card p-5">
                <legend className="eyebrow px-1 text-muted-foreground">How much would you like to pay now?</legend>
                <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${paymentChoice === "deposit" ? "border-primary bg-secondary" : "border-border"}`}>
                  <input
                    type="radio"
                    name="payment-choice"
                    value="deposit"
                    checked={paymentChoice === "deposit"}
                    onChange={() => setPaymentChoice("deposit")}
                    className="mt-1 accent-primary"
                  />
                  <span>
                    <span className="block font-semibold">Pay a 70% deposit</span>
                    <span className="block text-sm text-muted-foreground">
                      Pay 70% of all products now. Delivery is charged in full at checkout. The remaining 30% of product costs is due before pickup or delivery.
                    </span>
                  </span>
                </label>
                <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${paymentChoice === "full" ? "border-primary bg-secondary" : "border-border"}`}>
                  <input
                    type="radio"
                    name="payment-choice"
                    value="full"
                    checked={paymentChoice === "full"}
                    onChange={() => setPaymentChoice("full")}
                    className="mt-1 accent-primary"
                  />
                  <span>
                    <span className="block font-semibold">Pay in full</span>
                    <span className="block text-sm text-muted-foreground">
                      Pay the complete order total now, including custom cake options and delivery.
                    </span>
                  </span>
                </label>
              </fieldset>
            )}

            <div className="rounded-[1.5rem] border border-border bg-card p-5">
              <h2 className="eyebrow text-muted-foreground">How you&rsquo;d like to pay</h2>
              <Tabs
                value={method}
                onValueChange={(v) => setMethod(v as PayMethod)}
                className="mt-4"
              >
                <TabsList className={`grid w-full ${cardEnabled ? "grid-cols-3" : "grid-cols-2"}`}>
                  {cardEnabled && (
                    <TabsTrigger value="card" className="gap-2">
                      <CreditCard className="h-4 w-4" aria-hidden="true" />
                      Card
                    </TabsTrigger>
                  )}
                  <TabsTrigger value="whatsapp" className="gap-2">
                    <MessageCircle className="h-4 w-4" aria-hidden="true" />
                    Chat
                  </TabsTrigger>
                  <TabsTrigger value="bank_transfer" className="gap-2">
                    <Landmark className="h-4 w-4" aria-hidden="true" />
                    Bank transfer
                  </TabsTrigger>
                </TabsList>

                {cardEnabled && (
                  <TabsContent
                    value="card"
                    className="mt-5 space-y-3 text-sm text-muted-foreground"
                  >
                    <p>
                      Pay securely by card. We place your order, then hand you to Stripe&rsquo;s
                      payment page — your card details never touch this site.
                    </p>
                    {totals && totals.balance_cents > 0 && (
                      <p>
                        You&rsquo;ll be charged {formatMoney(totals.due_now_cents)} now, including
                        any items and delivery due in full. The {formatMoney(totals.balance_cents)}
                        balance is due before pickup or delivery.
                      </p>
                    )}
                  </TabsContent>
                )}

                <TabsContent value="whatsapp" className="mt-5 text-sm text-muted-foreground">
                  We place the order and open WhatsApp with an itemised receipt already written out,
                  so Wendy can confirm your date and send payment details.
                </TabsContent>

                <TabsContent value="bank_transfer" className="mt-5 space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Submit your order to continue to the secure payment page. The bank account
                    details and receipt upload are shown only after your order has been saved. Your
                    payment link has a three-hour window, so save it before leaving the page. If it
                    expires before your payment is submitted, contact Wendy to request a fresh link.
                  </p>
                </TabsContent>
              </Tabs>
            </div>

            <div className="flex items-start gap-3 rounded-[1.5rem] border border-border bg-secondary p-5">
              <input
                id="policies-accepted"
                type="checkbox"
                required
                checked={policiesAccepted}
                onChange={(event) => setPoliciesAccepted(event.target.checked)}
                className="mt-1 h-4 w-4 shrink-0 accent-primary"
              />
              <div>
                <Label htmlFor="policies-accepted">I accept the ordering policies.</Label>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Custom cakes require at least two weeks&rsquo; notice. All products use the 70% deposit policy, with delivery collected in full.
                  or full payment at checkout. Paid options are included in the total; any remaining balance is due before pickup or delivery. Delivery is
                  $30 in Etobicoke or $35 across the GTA zones. Changes and cancellations follow
                  the visible terms below. Payments are non-refundable once confirmed. Read the
                  full{" "}
                  <Link
                    to="/policies"
                    target="_blank"
                    className="font-semibold text-foreground underline decoration-gold underline-offset-4"
                  >
                    payment, pickup, delivery and allergen policies
                  </Link>
                  .
                </p>
              </div>
            </div>
          </div>

          <aside className="md:col-span-5">
            <div className="rounded-[1.5rem] border border-border bg-secondary p-6 md:sticky md:top-28">
              <h2 className="eyebrow text-muted-foreground">Your order</h2>
              <ul className="mt-4 space-y-3 text-sm">
                {(totals?.lines ?? []).map((line, i) => (
                  <li key={`${line.product_slug}-${i}`} className="flex justify-between gap-4">
                    <span>
                      {line.quantity} × {line.name}
                      {line.options_snapshot.length > 0 && (
                        <span className="block text-xs text-muted-foreground">
                          {line.options_snapshot.map((o) => o.choice_label).join(", ")}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatMoney(line.line_total_cents)}
                    </span>
                  </li>
                ))}
                {!totals &&
                  items.map((item, i) => (
                    <li key={`${item.slug}-${i}`} className="flex justify-between gap-4">
                      <span>
                        {item.quantity} × {item.name}
                      </span>
                      <span className="shrink-0 text-muted-foreground">Updating...</span>
                    </li>
                  ))}
              </ul>
              <div className="mt-5 space-y-2 border-t border-border pt-4 text-sm">
                <div className="flex justify-between">
                  <span>Subtotal</span>
                  <span>{formatMoney(totals?.subtotal_cents)}</span>
                </div>
                {totals && form.fulfilment === "delivery" && (
                  <div className="flex justify-between">
                    <span>
                      Delivery
                      {totals.delivery.detail ? (
                        <span className="block text-xs text-muted-foreground">
                          {totals.delivery.detail}
                        </span>
                      ) : null}
                    </span>
                    <span>{formatMoney(totals.delivery.fee_cents)}</span>
                  </div>
                )}
                {totals && (
                  <>
                    <div className="flex justify-between border-t border-border pt-2 font-semibold">
                      <span>Order total</span>
                      <span>{formatMoney(totals.total_cents)}</span>
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="font-semibold">Due now</span>
                      <span className="font-display text-xl">
                        {formatMoney(totals.due_now_cents)}
                      </span>
                    </div>
                    {totals.balance_cents > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Balance of {formatMoney(totals.balance_cents)} due before pickup or
                        delivery.
                      </p>
                    )}
                  </>
                )}
              </div>
              {quoting && (
                <p className="mt-3 text-xs text-muted-foreground">Working out your total…</p>
              )}
              {quote && !quote.ok && (
                <p className="mt-3 text-xs text-destructive">{quote.message}</p>
              )}
              <button
                type="submit"
                disabled={busy || !totals || !form.pickup_date || (form.fulfilment === "delivery" && (!form.delivery_area.trim() || !form.delivery_postal_code.trim()))}
                className="mt-6 w-full rounded-sm bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground disabled:opacity-60"
              >
                {busy
                  ? method === "card"
                    ? "Opening secure payment…"
                    : "Placing your order…"
                  : method === "card"
                    ? `Pay ${totals ? formatMoney(totals.due_now_cents) : "by card"} securely`
                    : method === "whatsapp"
                      ? "Place order & chat"
                      : "Submit order & continue to payment"}
              </button>
              <p className="mt-3 text-xs text-muted-foreground">
                {method === "card"
                  ? "Card orders are marked paid automatically once Stripe confirms the charge."
                  : "Orders stay unpaid until Wendy verifies the payment. Any remaining balance must be paid before pickup or delivery."}
              </p>
            </div>
          </aside>
        </form>
      </Section>
    </>
  );
}
