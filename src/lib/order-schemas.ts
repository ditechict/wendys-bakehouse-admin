/** Client-safe validation shared by every order entry point. */

export const MAX_TRANSFER_RECEIPT_BYTES = 15 * 1024 * 1024;
export const TRANSFER_RECEIPT_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic"] as const;
export const PAYMENT_SLIPS_BUCKET = "payment-slips";
