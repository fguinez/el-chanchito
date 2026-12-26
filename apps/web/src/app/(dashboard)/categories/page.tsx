"use client";

import Link from "next/link";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { WandSparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LoadError } from "@/components/ui/load-error";
import { getJson, isListOf } from "@/lib/api-json";
import { CategoriesCard } from "@/components/categories/CategoriesCard";
import { CategoryDetailSheet } from "@/components/categories/CategoryDetailSheet";
import { SuggestionsCard } from "@/components/categories/SuggestionsCard";
import { plural, type ApiCategory } from "@/components/categories/shared";
import { TransactionDetailSheet } from "@/components/transactions/transaction-detail-sheet";
import { useSelectedTransaction } from "@/components/transactions/use-selected-transaction";

// useSearchParams needs a Suspense boundary for the static prerender.
export default function CategoriesPage() {
  return (
    <Suspense
      fallback={<p className="text-muted-foreground">Cargando...</p>}
    >
      <CategoriesView />
    </Suspense>
  );
}

function CategoriesView() {
  const { selectedTxnId, selectTransaction } = useSelectedTransaction();
  const [categories, setCategories] = useState<ApiCategory[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  // Bumped on every reload so the cards below refetch.
  const [version, setVersion] = useState(0);
  const [categorizing, setCategorizing] = useState(false);
  const [categorizeResult, setCategorizeResult] = useState<string | null>(null);
  const [categorizeError, setCategorizeError] = useState<string | null>(null);
  // Only the latest load may update state, so a slow earlier response never
  // overwrites a newer one.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const data = await getJson<ApiCategory[]>("/api/categories", (body) =>
        isListOf(body, (c) => typeof c.name === "string")
      );
      if (seq !== loadSeq.current) return;
      setCategories(data);
      setVersion((v) => v + 1);
      setLoadError(null);
    } catch (error) {
      if (seq !== loadSeq.current) return;
      setLoadError(error);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleCategorize() {
    setCategorizing(true);
    setCategorizeResult(null);
    setCategorizeError(null);
    try {
      const res = await fetch("/api/categories", { method: "PUT" });
      if (!res.ok) throw new Error("failed");
      const { assigned } = (await res.json()) as { assigned: number };
      setCategorizeResult(
        assigned === 0
          ? "No había transacciones por actualizar"
          : plural(
              assigned,
              "transacción actualizada",
              "transacciones actualizadas"
            )
      );
      await load();
    } catch {
      setCategorizeError("No se pudo categorizar");
    } finally {
      setCategorizing(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3 max-[24rem]:flex-wrap">
        <div className="max-w-2xl">
          <h2 className="text-2xl font-bold">Categorías</h2>
          <p className="text-sm text-muted-foreground">
            Las transacciones nuevas se categorizan automáticamente al
            importarse, según tus{" "}
            <Link href="/automations" className="underline underline-offset-4">
              automatizaciones
            </Link>
            . &quot;Categorizar ahora&quot; vuelve a aplicarlas a las
            transacciones existentes, sin cambiar lo que editaste a mano.
          </p>
        </div>
        <div className="flex flex-col items-end gap-1 max-[24rem]:items-start">
          <Button
            size="sm"
            onClick={handleCategorize}
            disabled={categorizing || !categories}
          >
            <WandSparkles className="h-4 w-4" />
            {categorizing ? "Categorizando..." : "Categorizar ahora"}
          </Button>
          {categorizeResult && (
            <p role="status" className="text-sm text-muted-foreground">
              {categorizeResult}
            </p>
          )}
          {categorizeError && (
            <p className="text-sm text-destructive">{categorizeError}</p>
          )}
        </div>
      </div>

      {loadError != null && !categories ? (
        <LoadError error={loadError} onRetry={load}>
          No se pudieron cargar las categorías.
        </LoadError>
      ) : !categories ? (
        <p className="text-muted-foreground">Cargando...</p>
      ) : (
        <>
          {loadError != null && (
            <LoadError error={loadError} onRetry={load}>
              No se pudieron actualizar las categorías; lo que ves puede estar
              desactualizado.
            </LoadError>
          )}
          <CategoriesCard
            categories={categories}
            version={version}
            onChange={load}
          />
          <SuggestionsCard
            categories={categories}
            version={version}
            onChange={load}
          />
          <CategoryDetailSheet
            categories={categories}
            refreshKey={version}
          />
        </>
      )}
      <TransactionDetailSheet
        transactionId={selectedTxnId}
        onClose={() => selectTransaction(null)}
        onChanged={load}
      />
    </div>
  );
}
