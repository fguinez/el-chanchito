import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** What the "Pendiente" badge means, for its tooltip. */
export const PENDING_TITLE = "Autorización pendiente: el comercio aún no la confirma";

/** A card authorization the merchant has not settled yet (V055's is_pending). */
export function PendingBadge({ className }: { className?: string }) {
  return (
    <Badge
      variant="outline"
      className={cn("border-dashed text-xs text-amber-700 dark:text-amber-400", className)}
      title={PENDING_TITLE}
    >
      Pendiente
      <span className="sr-only">: {PENDING_TITLE.split(": ")[1]}</span>
    </Badge>
  );
}
