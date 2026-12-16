import { formatAmount, formatClpRate } from "./utils";

/** What the merchant charged, in its own currency (V054), for a purchase
 *  billed in another one. Signed like the billed amount. */
export interface OriginalAmount {
  amount: number;
  currency: string;
}

const RATE_FORMAT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** The pair stored on a transaction row, or null when the source gave none.
 *  NUMERIC arrives as a string from raw SQL and as a number from Drizzle. */
export function originalAmountFrom(
  amount: number | string | null,
  currency: string | null
): OriginalAmount | null {
  if (amount == null || currency == null) return null;
  const value = Number(amount);
  return Number.isFinite(value) ? { amount: value, currency } : null;
}

/** "1 USD = 19.80 MXN": the rate implied by the billed and original amounts,
 *  one unit of the stronger currency against the other, or null when either
 *  amount is zero or both are in one currency. Two decimals whatever the
 *  counter currency's own minor unit, so "1 USD = 150.37 JPY" keeps its cents. */
export function formatImpliedRate(
  original: OriginalAmount,
  billedAmount: number,
  billedCurrency: string
): string | null {
  const billed = Math.abs(billedAmount);
  const merchant = Math.abs(original.amount);
  if (billed === 0 || merchant === 0) return null;
  if (original.currency === billedCurrency) return null;
  const [unit, counter, rate] =
    merchant >= billed
      ? [billedCurrency, original.currency, merchant / billed]
      : [original.currency, billedCurrency, billed / merchant];
  const price =
    counter === "CLP" ? formatClpRate(rate) : `${RATE_FORMAT.format(rate)} ${counter}`;
  return `1 ${unit} = ${price}`;
}

/** "1,000.00 MXN · 1 USD = 19.80 MXN", the line shown under a billed amount. */
export function formatOriginalLine(
  original: OriginalAmount,
  billedAmount: number,
  billedCurrency: string
): string {
  const amount = formatAmount(original.currency, Math.abs(original.amount));
  const rate = formatImpliedRate(original, billedAmount, billedCurrency);
  return rate ? `${amount} · ${rate}` : amount;
}
