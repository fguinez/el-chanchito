import { formatOriginalLine, originalAmountFrom } from "@/lib/original-amount";
import { cn } from "@/lib/utils";

/** The merchant's own amount and the implied rate, under a billed amount;
 *  nothing when the transaction carries no original amount. */
export function OriginalAmountNote({
  amount,
  currency,
  billedAmount,
  billedCurrency,
  className,
}: {
  amount: number | null;
  currency: string | null;
  billedAmount: number;
  billedCurrency: string;
  className?: string;
}) {
  const original = originalAmountFrom(amount, currency);
  if (!original) return null;
  return (
    <span
      className={cn(
        "block text-xs font-normal text-muted-foreground",
        className
      )}
    >
      {formatOriginalLine(original, billedAmount, billedCurrency)}
    </span>
  );
}
