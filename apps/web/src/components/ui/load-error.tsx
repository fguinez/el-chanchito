"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-json";
import { cn } from "@/lib/utils";

/**
 * What a page shows in place of data it could not load: `children` says what
 * is missing, and "Reintentar" loads it again. The text is announced, and
 * again when a retry fails; the button keeps the focus meanwhile. A retry
 * lasts as long as the promise `onRetry` returns, or while `retrying` is set.
 *
 * `error` is what the load threw. An expired session gets a way to sign in
 * instead, in another tab so nothing typed in this one is lost.
 */
export function LoadError({
  error,
  retrying = false,
  onRetry,
  className,
  children,
}: {
  error?: unknown;
  retrying?: boolean;
  onRetry: () => unknown;
  className?: string;
  children: ReactNode;
}) {
  const [waiting, setWaiting] = useState(false);
  const busy = retrying || waiting;
  const signedOut = error instanceof ApiError && error.status === 401;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)}>
      <p role="alert" className="text-sm text-destructive">
        {busy ? (
          "Reintentando…"
        ) : (
          <>
            {children}
            {signedOut && (
              <>
                {" "}
                Tu sesión expiró:{" "}
                <a
                  href="/login"
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  inicia sesión en otra pestaña
                </a>{" "}
                y reintenta.
              </>
            )}
          </>
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={busy || undefined}
        className={cn(busy && "opacity-50")}
        onClick={async () => {
          if (busy) return;
          setWaiting(true);
          try {
            await onRetry();
          } finally {
            setWaiting(false);
          }
        }}
      >
        Reintentar
      </Button>
    </div>
  );
}
