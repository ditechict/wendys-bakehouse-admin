-- Migration 22: Phase 0 payment hardening.
-- Ensures the payment transition, confirmation, and expiry triggers exist on
-- public.orders, and enforces at most one pending Stripe ledger reservation
-- per order. Idempotent and safe to apply more than once. Migration 14 is not
-- included.

BEGIN;

-- Ensure the payment-link expiry column exists even on a fresh install that
-- skipped or only partly applied migration 13.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_link_expires_at timestamptz;

-- Keep the latest trigger function definitions in this migration so the
-- required triggers cannot depend on an earlier partial apply. The bodies
-- match migrations 13 and 17.
CREATE OR REPLACE FUNCTION public.set_bank_transfer_payment_link_expiry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.checkout_method = 'bank_transfer'
     AND NEW.payment_link_expires_at IS NULL THEN
    NEW.payment_link_expires_at := clock_timestamp() + interval '3 hours';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_order_payment_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  allowed boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.checkout_method IN ('bank_transfer', 'whatsapp')
       AND NEW.payment_status <> 'not_paid' THEN
      RAISE EXCEPTION 'Non-card orders must start unpaid';
    END IF;
    IF NEW.checkout_method NOT IN ('bank_transfer', 'whatsapp', 'card') THEN
      RAISE EXCEPTION 'Unknown checkout method';
    END IF;
    IF NEW.checkout_method = 'card' AND NEW.payment_status <> 'pending' THEN
      RAISE EXCEPTION 'Card orders must start pending';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.payment_status IS NOT DISTINCT FROM OLD.payment_status THEN
    RETURN NEW;
  END IF;

  allowed :=
    (OLD.payment_status = 'not_paid'
      AND NEW.payment_status IN ('pending_verification', 'partially_paid', 'paid')
      AND (NEW.payment_status <> 'pending_verification' OR NEW.slip_path IS NOT NULL))
    OR (OLD.payment_status = 'pending_verification'
      AND NEW.payment_status IN ('partially_paid', 'paid', 'not_paid'))
    OR (OLD.payment_status = 'pending'
      AND NEW.payment_status IN ('partially_paid', 'paid', 'expired', 'failed', 'not_paid'))
    OR (OLD.payment_status = 'partially_paid'
      AND NEW.payment_status IN ('pending_verification', 'paid', 'not_paid', 'refunded')
      AND (NEW.payment_status <> 'pending_verification' OR NEW.slip_path IS NOT NULL))
    OR (OLD.payment_status IN ('expired', 'failed')
      AND NEW.payment_status IN ('not_paid', 'partially_paid', 'paid'))
    OR (OLD.payment_status = 'paid' AND NEW.payment_status = 'refunded');

  IF NOT allowed THEN
    RAISE EXCEPTION 'Disallowed payment transition: % -> %', OLD.payment_status, NEW.payment_status;
  END IF;

  IF NEW.payment_status = 'pending_verification'
     AND OLD.checkout_method = 'card' THEN
    RAISE EXCEPTION 'Card orders cannot enter bank-transfer verification';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.require_paid_before_order_confirmation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status = 'confirmed'
     AND OLD.status IS DISTINCT FROM NEW.status
     AND NEW.payment_status NOT IN ('paid', 'partially_paid') THEN
    RAISE EXCEPTION 'The required deposit or full payment must be verified before confirming the order';
  END IF;
  RETURN NEW;
END;
$function$;

-- Old unpaid bank-transfer links from migration 13 were backfilled as
-- created_at + 3 hours, so many are already expired. Policy: do not extend
-- them automatically and do not make them look valid. An expired link stays
-- unusable; staff must issue a fresh link with adminRenewTransferPaymentLink.
-- Only rows without any expiry get the standard three-hour window from their
-- creation time (still expired when the order is older than three hours).
UPDATE public.orders
SET payment_link_expires_at = created_at + interval '3 hours'
WHERE checkout_method = 'bank_transfer'
  AND payment_status IN ('not_paid', 'partially_paid')
  AND payment_link_expires_at IS NULL;

DO $$
DECLARE
  expired_count integer;
BEGIN
  SELECT count(*) INTO expired_count
  FROM public.orders
  WHERE checkout_method = 'bank_transfer'
    AND payment_status IN ('not_paid', 'partially_paid')
    AND payment_link_expires_at IS NOT NULL
    AND payment_link_expires_at <= now();
  IF expired_count > 0 THEN
    RAISE NOTICE 'Migration 22: % unpaid bank-transfer order(s) keep already-expired payment links. Renew them in the admin panel.', expired_count;
  END IF;
END $$;

-- Remove any existing trigger on public.orders that already calls one of the
-- three functions, regardless of its name. This avoids duplicate triggers on
-- databases where a differently named trigger was created earlier.
DO $$
DECLARE
  trigger_row record;
BEGIN
  FOR trigger_row IN
    SELECT tg.tgname
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = tg.tgfoid
    WHERE n.nspname = 'public'
      AND c.relname = 'orders'
      AND NOT tg.tgisinternal
      AND p.pronamespace = n.oid
      AND p.proname IN (
        'set_bank_transfer_payment_link_expiry',
        'enforce_order_payment_transition',
        'require_paid_before_order_confirmation'
      )
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.orders', trigger_row.tgname);
  END LOOP;
END $$;

CREATE TRIGGER orders_set_bank_transfer_payment_link_expiry
BEFORE INSERT ON public.orders
FOR EACH ROW
EXECUTE FUNCTION public.set_bank_transfer_payment_link_expiry();

CREATE TRIGGER orders_require_paid_before_confirmation
BEFORE UPDATE OF status ON public.orders
FOR EACH ROW
EXECUTE FUNCTION public.require_paid_before_order_confirmation();

CREATE TRIGGER orders_enforce_payment_transition
BEFORE INSERT OR UPDATE ON public.orders
FOR EACH ROW
EXECUTE FUNCTION public.enforce_order_payment_transition();

CREATE INDEX IF NOT EXISTS orders_unpaid_transfer_link_expiry_idx
  ON public.orders (payment_link_expires_at)
  WHERE checkout_method = 'bank_transfer' AND payment_status = 'not_paid';

-- Allow at most one pending Stripe payment per order. Fail closed with a clear
-- message if duplicates already exist so an operator can reconcile them
-- before the index is created.
DO $$
DECLARE
  duplicate_count integer;
  duplicate_orders text;
BEGIN
  SELECT count(*), string_agg(order_id::text, ', ' ORDER BY order_id)
    INTO duplicate_count, duplicate_orders
  FROM (
    SELECT order_id
    FROM public.order_payments
    WHERE provider = 'stripe'
      AND payment_status = 'pending'
    GROUP BY order_id
    HAVING count(*) > 1
  ) duplicates;

  IF duplicate_count > 0 THEN
    RAISE EXCEPTION
      'Cannot enforce one pending Stripe payment per order: % order(s) have multiple pending rows: %',
      duplicate_count, duplicate_orders;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS order_payments_one_pending_stripe_idx
  ON public.order_payments (order_id)
  WHERE provider = 'stripe' AND payment_status = 'pending';

COMMIT;