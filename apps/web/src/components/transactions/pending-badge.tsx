import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** What the "Pendiente" badge means, one line each, shown on hover or focus. */
const PENDING_LINES = [
  "El banco autorizó el cargo, pero el comercio aún no lo confirma.",
  "La transacción puede cambiar o desaparecer.",
];
const PENDING_EXPLANATION = PENDING_LINES.join(" ");

/** A card authorization the merchant has not settled yet (V055's is_pending). */
export function PendingBadge({ className }: { className?: string }) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Badge
          variant="outline"
          tabIndex={0}
          className={cn(
            "cursor-help border-dashed text-xs text-amber-700 focus-visible:outline-2 focus-visible:outline-ring dark:text-amber-400",
            className
          )}
        >
          Pendiente
          <span className="sr-only">: {PENDING_EXPLANATION}</span>
        </Badge>
      </TooltipTrigger>
      {/* Lines of their own: a wrapped paragraph leaves the box at max width with a gap on the right. */}
      <TooltipContent className="max-w-md">
        {PENDING_LINES.map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}
