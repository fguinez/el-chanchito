import { formatOriginalAmount, originalAmountFrom } from "@/lib/original-amount";
import { cn } from "@/lib/utils";

/** The merchant's own amount under a billed amount; nothing when the
 *  transaction carries no original amount. */
export function OriginalAmountNote({
  amount,
  currency,
  className,
}: {
  amount: number | null;
  currency: string | null;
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
      {formatOriginalAmount(original)}
    </span>
  );
}
