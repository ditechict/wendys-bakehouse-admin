import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { PageHeader, Section } from "@/components/site/Bits";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatMoney } from "@/lib/shop";
import { getTransferPayment, prepareTransferReceipt, submitTransferReceipt } from "@/lib/orders.functions";
import { MAX_TRANSFER_RECEIPT_BYTES, PAYMENT_SLIPS_BUCKET, TRANSFER_RECEIPT_TYPES } from "@/lib/order-schemas";
import { supabase } from "@/integrations/supabase/client";

type ReceiptType = (typeof TRANSFER_RECEIPT_TYPES)[number];

function isReceiptType(type: string): type is ReceiptType {
  return TRANSFER_RECEIPT_TYPES.some((supportedType) => supportedType === type);
}

export const Route = createFileRoute("/pay-order")({
  head: () => ({
    meta: [
      { title: "Complete your order payment — Wendy's Bakehouse" },
      { name: "robots", content: "noindex,nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: OrderPaymentPage,
});

type Payment = {
  reference: string;
  paymentStatus: string;
  cancelled: boolean;
  totalCents: number;
  dueNowCents: number;
  balanceCents: number;
  slipUploaded: boolean;
  expiresAt: string;
  expired: boolean;
  bank: {
    bank_account_name: string;
    bank_account_number: string;
    bank_name: string;
    bank_note: string | null;
  } | null;
};

function OrderPaymentPage() {
  const getPayment = useServerFn(getTransferPayment);
  const prepareReceipt = useServerFn(prepareTransferReceipt);
  const confirmReceipt = useServerFn(submitTransferReceipt);
  const [reference, setReference] = useState("");
  const [access, setAccess] = useState("");
  const [payment, setPayment] = useState<Payment | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [payer, setPayer] = useState("");
  const [transferReference, setTransferReference] = useState("");
  const [date, setDate] = useState("");
  const [slip, setSlip] = useState<{ file: File; uploadId: string } | null>(null);
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const secondsRemaining = payment
    ? Math.max(0, Math.ceil((Date.parse(payment.expiresAt) - clock) / 1000))
    : 0;
  const isExpired = Boolean(
    payment &&
    (payment.expired || (["not_paid", "partially_paid"].includes(payment.paymentStatus) && secondsRemaining <= 0)),
  );
  const countdown = [
    Math.floor(secondsRemaining / 3600),
    Math.floor((secondsRemaining % 3600) / 60),
    secondsRemaining % 60,
  ].map((n) => String(n).padStart(2, "0")).join(":");

  useEffect(() => {
    // The bearer access key is in the URL fragment: it is never sent as part
    // of a page request or included in referrer headers.
    const url = new URL(window.location.href);
    const ref = url.searchParams.get("reference") ?? "";
    const key = new URLSearchParams(url.hash.slice(1)).get("access") ?? "";
    setReference(ref);
    setAccess(key);
    if (!ref || !key) {
      setError("Use the secure payment link supplied after submitting your order.");
      setLoading(false);
      return;
    }
    getPayment({ data: { reference: ref, access: key } })
      .then(setPayment)
      .catch((e) => setError(e instanceof Error ? e.message : "Unable to load this payment."))
      .finally(() => setLoading(false));
  }, [getPayment]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !slip) return;
    const { file, uploadId } = slip;
    if (!isReceiptType(file.type) || file.size === 0 || file.size > MAX_TRANSFER_RECEIPT_BYTES) {
      toast.error("Upload a JPG, PNG, WebP or HEIC receipt up to 15 MB.");
      return;
    }
    setBusy(true);
    try {
      const receipt = { reference, access, uploadId, contentType: file.type };
      const upload = await prepareReceipt({ data: { ...receipt, size: file.size } });
      if (upload.state === "ready") {
        const { error: uploadError } = await supabase.storage
          .from(PAYMENT_SLIPS_BUCKET)
          .uploadToSignedUrl(upload.path, upload.token, file, { contentType: file.type });
        if (uploadError) throw new Error("Could not upload the receipt. Please try again.");
      }
      if (upload.state !== "confirmed") {
        await confirmReceipt({
          data: {
            ...receipt,
            payer_name: payer,
            transfer_reference: transferReference || undefined,
            transfer_date: date || undefined,
          },
        });
      }
      setPayment((prev) => prev ? { ...prev, paymentStatus: "pending_verification", slipUploaded: true } : prev);
      setSlip(null);
      toast.success("Receipt submitted. Your payment is awaiting verification.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Receipt submission failed.");
    } finally {
      setBusy(false);
    }
  }

  const bank = payment?.bank ?? null;

  return (
    <>
      <PageHeader
        eyebrow={reference ? `Order ${reference}` : "Order payment"}
        title="Complete your bank transfer"
        lead="Your order is saved. Transfer the amount due, then upload your payment receipt for verification."
      />
      <Section>
        <div className="mx-auto max-w-2xl space-y-6">
          {loading && <p role="status">Loading your secure payment details…</p>}
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {payment && (
            <>
              <div className="rounded-[1.5rem] border border-border bg-card p-6 space-y-3">
                <h2 className="font-display text-2xl">Order {payment.reference}</h2>
                <p>Order total: <strong>{formatMoney(payment.totalCents)}</strong></p>
                <p>Amount due now: <strong>{formatMoney(payment.dueNowCents)}</strong></p>
                {payment.balanceCents > 0 && <p>Balance due later: {formatMoney(payment.balanceCents)}</p>}
                <p className="capitalize">Payment status: {payment.paymentStatus.replaceAll("_", " ")}</p>
                {["not_paid", "partially_paid"].includes(payment.paymentStatus) && !isExpired && (
                  <p className="text-sm font-semibold text-destructive">
                    Payment link expires in {countdown} · {new Date(payment.expiresAt).toLocaleString()}
                  </p>
                )}
                {["not_paid", "partially_paid"].includes(payment.paymentStatus) && isExpired && (
                  <p role="alert" className="text-sm font-semibold text-destructive">
                    This payment link expired at {new Date(payment.expiresAt).toLocaleString()}.
                  </p>
                )}
                <p className="text-sm text-muted-foreground">
                  Save your private payment link to return later without placing another order.
                  Anyone with this link can view the payment instructions, so keep it private.
                </p>
                <button type="button" className="rounded-sm border border-input px-4 py-2 text-sm" onClick={() => {
                  navigator.clipboard.writeText(window.location.href).then(() => toast.success("Private payment link copied")).catch(() => toast.error("Unable to copy the link"));
                }}>Copy private payment link</button>
              </div>
              {!payment.cancelled && ["not_paid", "partially_paid"].includes(payment.paymentStatus) && !isExpired && bank && (
                <>
                  <div className="rounded-[1.5rem] border border-border bg-secondary p-6 space-y-2">
                    <h2 className="font-display text-xl">Transfer to this account</h2>
                    <p className="font-semibold">{bank.bank_account_name}</p>
                    <p>{bank.bank_name}</p>
                    <p>Account number: <strong>{bank.bank_account_number}</strong></p>
                    {bank.bank_note && <p className="text-sm text-muted-foreground">{bank.bank_note}</p>}
                    <button type="button" className="rounded-sm border border-input px-4 py-2 text-sm" onClick={() => {
                      navigator.clipboard.writeText(bank.bank_account_number).then(() => toast.success("Account number copied")).catch(() => toast.error("Unable to copy account number"));
                    }}>Copy account number</button>
                  </div>
                  <form className="space-y-5 rounded-[1.5rem] border border-border p-6" onSubmit={submit}>
                    <h2 className="font-display text-xl">Submit payment receipt</h2>
                    <div className="space-y-2">
                      <Label htmlFor="payer">Name on the transfer</Label>
                      <Input id="payer" required maxLength={100} value={payer} onChange={e => setPayer(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="reference">Transfer reference (optional)</Label>
                      <Input id="reference" maxLength={80} value={transferReference} onChange={e => setTransferReference(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="date">Transfer date (optional)</Label>
                      <Input id="date" type="date" value={date} onChange={e => setDate(e.target.value)} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="slip">Payment receipt (JPG, PNG, WebP or HEIC, up to 15 MB)</Label>
                      <Input id="slip" required type="file" accept={TRANSFER_RECEIPT_TYPES.join(",")} disabled={busy} onChange={(e) => {
                        const file = e.target.files?.[0];
                        setSlip(file ? { file, uploadId: crypto.randomUUID() } : null);
                      }} />
                    </div>
                    <button type="submit" disabled={busy || !slip} className="rounded-sm bg-primary px-5 py-3 font-semibold text-primary-foreground disabled:opacity-60">
                      {busy ? "Submitting receipt…" : "Submit receipt for verification"}
                    </button>
                  </form>
                </>
              )}
              {["not_paid", "partially_paid"].includes(payment.paymentStatus) && isExpired && !payment.cancelled && (
                <div role="alert" className="rounded-[1.5rem] border border-border p-6 space-y-3">
                  <h2 className="font-display text-xl">Payment link expired</h2>
                  <p className="text-sm text-muted-foreground">
                    The three-hour payment window has ended. Your order record is still saved, but
                    this link can no longer show bank details or accept a receipt. Contact Wendy
                    with your order reference to request a fresh payment link. Please do not place
                    the order again.
                  </p>
                  <a
                    href={`https://wa.me/16476202518?text=${encodeURIComponent(`Hello Wendy, my order ${payment.reference} payment link has expired. Please help me with a new payment link.`)}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-block rounded-sm bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
                  >
                    Request a new payment link
                  </a>
                </div>
              )}
              {(payment.paymentStatus === "pending_verification" || payment.slipUploaded) && (
                <div role="status" className="rounded-[1.5rem] border border-border p-6">
                  Your receipt has been received. Wendy will verify the transfer. No second order is needed.
                </div>
              )}
              {payment.paymentStatus === "paid" && <p role="status">Payment confirmed. Thank you!</p>}
              {payment.cancelled && <p role="status">This order has been cancelled. Contact the bakery for assistance.</p>}
            </>
          )}
          <Link to="/menu" search={{}} className="inline-block underline">Back to the menu</Link>
        </div>
      </Section>
    </>
  );
}
