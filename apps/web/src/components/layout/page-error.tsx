"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";

/**
 * The last resort when a page breaks while rendering (the routes' error.tsx).
 * Pages report a failed load themselves, with LoadError. Retrying mounts the
 * page again, which loads its data again.
 */
export function PageError({
  error,
  reset,
}: {
  error: unknown;
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="space-y-3">
      <h2 className="text-2xl font-bold">Algo salió mal</h2>
      <p role="alert" className="text-sm text-destructive">
        No se pudo mostrar esta página. Tus datos guardados no cambiaron.
      </p>
      <Button type="button" variant="outline" onClick={reset}>
        Reintentar
      </Button>
    </div>
  );
}
