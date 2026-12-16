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
 *  transaction carries no original amount. Given the billed figure, hovering or
 *  focusing it shows the implied rate. */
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
  const rate =
    billed && formatImpliedRate(original, billed.amount, billed.currency);
  const text = formatOriginalAmount(original);
  const lineClass = cn(
    "block text-xs font-normal text-muted-foreground",
    className
  );
  if (!rate) return <span className={lineClass}>{text}</span>;
  // Only the text triggers, not the block's full cell width; the delay keeps a
  // sweep down the amount column from flashing every row's rate.
  return (
    <span className={lineClass}>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className="rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
          >
            {text}
          </span>
        </TooltipTrigger>
        <TooltipContent side="left">Tipo de cambio: {rate}</TooltipContent>
      </Tooltip>
    </span>
  );
}
