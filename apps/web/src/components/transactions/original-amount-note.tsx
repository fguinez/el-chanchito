import {
  formatImpliedRate,
  formatOriginalAmount,
  originalAmountFrom,
} from "@/lib/original-amount";
import { cn } from "@/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/** The merchant's own amount under a billed amount; nothing when the
 *  transaction carries no original amount. Given the billed figure, hovering
 *  it shows the implied rate. */
export function OriginalAmountNote({
  amount,
  currency,
  billed,
  className,
}: {
  amount: number | null;
  currency: string | null;
  billed?: { amount: number; currency: string };
  className?: string;
}) {
  const original = originalAmountFrom(amount, currency);
  if (!original) return null;
  const note = (
    <span
      className={cn(
        "block text-xs font-normal text-muted-foreground",
        className
      )}
    >
      {formatOriginalAmount(original)}
    </span>
  );
  const rate =
    billed && formatImpliedRate(original, billed.amount, billed.currency);
  if (!rate) return note;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{note}</TooltipTrigger>
      <TooltipContent side="left">Tipo de cambio: {rate}</TooltipContent>
    </Tooltip>
  );
}
