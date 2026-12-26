"use client";

// Gastos > Rubros: monthly spending by rubro, with a rubro's detail panel
// (`?rubro=`) and a transaction's (`?txn=`) on top.

import { Suspense, useMemo, useState } from "react";
import { RubroDetailSheet } from "@/components/expenses/RubroDetailSheet";
import { SpendByMonth } from "@/components/expenses/SpendByMonth";
import { useMerchantCategoryCatalog } from "@/components/transactions/rubro-filter";
import { TransactionDetailSheet } from "@/components/transactions/transaction-detail-sheet";
import { useSelectedTransaction } from "@/components/transactions/use-selected-transaction";
import { merchantCategoryGroupOf } from "@/lib/merchant-category";

// useSearchParams needs a Suspense boundary for the static prerender.
export default function ExpenseRubrosPage() {
  return (
    <Suspense fallback={<p className="text-muted-foreground">Cargando...</p>}>
      <RubrosView />
    </Suspense>
  );
}

function RubrosView() {
  const { selectedTxnId, selectTransaction } = useSelectedTransaction();
  const { catalog, error } = useMerchantCategoryCatalog();
  // Bumped after a transaction edit, so every figure refetches.
  const [version, setVersion] = useState(0);
  const groupOfCode = useMemo(() => {
    const listed = new Map(catalog?.codes.map((c) => [c.code, c.groupSlug]));
    return (code: string) => merchantCategoryGroupOf(code, listed);
  }, [catalog]);

  return (
    <>
      {error && (
        <p className="mb-6 text-sm text-destructive">
          No se pudieron cargar los códigos de los rubros. Recarga la página para verlos.
        </p>
      )}
      <SpendByMonth
        dimension="rubro"
        groupOfCode={catalog ? groupOfCode : undefined}
        refreshKey={version}
      />
      <RubroDetailSheet
        catalog={catalog}
        catalogError={error}
        groupOfCode={groupOfCode}
        refreshKey={version}
      />
      <TransactionDetailSheet
        transactionId={selectedTxnId}
        onClose={() => selectTransaction(null)}
        onChanged={() => setVersion((v) => v + 1)}
      />
    </>
  );
}
