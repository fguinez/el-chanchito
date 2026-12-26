"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SortableTableHead } from "@/components/ui/sortable-table-head";
import { ClpInput } from "@/components/ui/clp-input";
import { Input } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { LoadError } from "@/components/ui/load-error";
import { PendingBadge } from "@/components/transactions/pending-badge";
import { useSortableData } from "@/lib/use-sortable-data";
import { formatLocalDate } from "@/lib/monitors/dates";
import { SEARCH_DEBOUNCE_MS } from "@/lib/use-debounced-value";
import { cn, formatAmount, formatCLP, formatPlainDateEs } from "@/lib/utils";
import { OriginalAmountNote } from "@/components/transactions/original-amount-note";
import { clpTotals } from "@/lib/transactions";
import { CsvImport } from "@/components/dashboard/CsvImport";
import { TransactionDetailSheet } from "@/components/transactions/transaction-detail-sheet";
import { useTransactionPages } from "@/components/transactions/use-transaction-pages";
import { useSelectedTransaction } from "@/components/transactions/use-selected-transaction";
import {
  onlyCurrency,
  ProductSelect,
  useActiveProducts,
  useCategories,
} from "@/components/transactions/pickers";
import { CategoryPicker } from "@/components/categories/CategoryPicker";
import { categoryPath } from "@/lib/category-tree";
import { LOCATION_TEXT_MAX_LENGTH } from "@/lib/transaction-location";
import { CategoryDonut } from "@/components/charts/category-donut";
import {
  RubroCoverageNote,
  SpendDimensionToggle,
} from "@/components/charts/spend-dimension";
import {
  RubroFilter,
  useMerchantCategoryCatalog,
} from "@/components/transactions/rubro-filter";
import { SpendBreakdownNote } from "@/components/charts/spend-breakdown";
import { useCategorySpend } from "@/components/charts/use-category-spend";
import {
  isNetOfRefunds,
  spendKey,
  UNCATEGORIZED_NAME,
  UNCATEGORIZED_PARAM,
} from "@/lib/category-spend";
import { CLP_INPUT_ERRORS, parseClpInput } from "@/lib/clp-input";
import { rubroFilterText } from "@/lib/rubro-filter";
import {
  parseExpensesFilters,
  type ExpensesFilters,
} from "@/lib/expenses-filters";

/** The currency the CLP-only manual form and totals work in. */
const CLP = "CLP";
const NO_RUBROS: readonly string[] = [];
const REASONS = new Intl.ListFormat("es", { type: "conjunction" });

interface Transaction {
  id: string;
  description: string;
  amount: number;
  transactionDate: string;
  createdAt: string;
  scheduledMonth: string | null;
  source: string;
  /** Currency of the transaction's product; `amount` is in it. */
  currency: string;
  /** Linked to an internal transfer: listed, but left out of the totals. */
  isInternalTransfer: boolean;
  /** A card authorization not settled yet (V055). */
  isPending: boolean;
  notes: string | null;
  /** The merchant's own amount and currency (V054); null when not reported. */
  originalAmount: number | null;
  originalCurrency: string | null;
  /** The category, resolved to a name client-side from GET /api/categories. */
  categoryId: string | null;
}

const isTransaction = (t: Transaction) =>
  typeof t.id === "string" && Number.isFinite(t.amount);

type TransactionSortKey =
  | "fecha"
  | "descripcion"
  | "categoria"
  | "fuente"
  | "monto";

/** The current month as "YYYY-MM", for the <input type="month"> default. */
function currentMonthInput(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

/** `query` without its search, to tell a new search from a new scope. */
function withoutSearch(query: string): string {
  const params = new URLSearchParams(query);
  params.delete("q");
  return params.toString();
}

/**
 * The search box's text, in step with the URL's `q`: typing writes q once the
 * keys pause (SEARCH_DEBOUNCE_MS), so the list fetches per pause rather than
 * per key, and a q changed from outside (back/forward, a link) refills the
 * box. The latest `writeQ` is the one a pause calls.
 */
function useUrlSearchText(urlQ: string, writeQ: (q: string | null) => void) {
  const [text, setText] = useState(urlQ);
  // The q the URL holds after this box's own writes (a different one came
  // from outside) and the last URL q seen, to react once per change.
  const [expectedQ, setExpectedQ] = useState(urlQ);
  const [seenQ, setSeenQ] = useState(urlQ);
  if (urlQ !== seenQ) {
    setSeenQ(urlQ);
    if (urlQ !== expectedQ) {
      setExpectedQ(urlQ);
      setText(urlQ);
    }
  }

  const latestWrite = useRef(writeQ);
  useEffect(() => {
    latestWrite.current = writeQ;
  });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const onChange = useCallback((next: string) => {
    setText(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const q = next.trim();
      setExpectedQ(q);
      latestWrite.current(q || null);
    }, SEARCH_DEBOUNCE_MS);
  }, []);

  return { text, onChange, pending: text.trim() !== urlQ };
}

/**
 * Sets (or, with null, removes) URL filters, keeping every other param
 * (`?txn=` included). It builds on the last query written: `search`, the URL's,
 * lags behind it while a navigation loads.
 */
function useSetFilters(search: string) {
  const router = useRouter();
  const pathname = usePathname();
  const written = useRef(search);
  useEffect(() => {
    written.current = search;
  }, [search]);
  return useCallback(
    (updates: Partial<Record<keyof ExpensesFilters, string | null>>) => {
      const params = new URLSearchParams(written.current);
      for (const [key, value] of Object.entries(updates)) {
        if (value) params.set(key, value);
        else params.delete(key);
      }
      const query = params.toString();
      written.current = query;
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [router, pathname]
  );
}

// useSearchParams needs a Suspense boundary for the static prerender.
export default function ExpensesPage() {
  return (
    <Suspense fallback={<ExpensesSkeleton />}>
      <ExpensesView />
    </Suspense>
  );
}

/** Static shell for the prerender, before search params are available. */
function ExpensesSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true">
      <div className="grid gap-4 md:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Card key={i}>
            <CardHeader className="pb-2">
              <div className="h-4 w-24 animate-pulse rounded bg-muted" />
              <div className="h-6 w-32 animate-pulse rounded bg-muted" />
            </CardHeader>
          </Card>
        ))}
      </div>
      <Card>
        <CardContent className="space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-5 animate-pulse rounded bg-muted" />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

function ExpensesView() {
  const { selectedTxnId, selectTransaction, rowProps } =
    useSelectedTransaction();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  // A from/to day window (transaction date) replaces the month picker's
  // budget month while either side is set; picking a month clears it.
  const filters = useMemo(
    () => parseExpensesFilters(new URLSearchParams(search)),
    [search]
  );
  const hasWindow = filters.from != null || filters.to != null;

  const [month, setMonth] = useState(currentMonthInput());
  // Bumped after an edit so the list and the donut refetch.
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey((n) => n + 1), []);
  const [description, setDescription] = useState("");
  const [place, setPlace] = useState("");
  const [amount, setAmount] = useState("");
  const [isExpense, setIsExpense] = useState(true);
  const [productId, setProductId] = useState("");
  const [transactionDate, setTransactionDate] = useState(
    formatLocalDate(new Date())
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [recategorizeFailed, setRecategorizeFailed] = useState(false);

  const { categories, ...categoriesLoad } = useCategories();
  // "Viajes / Japón" for a subcategory, so a filter chip or sort says which.
  const categoriesById = useMemo(
    () => new Map(categories.map((c) => [c.id, c])),
    [categories]
  );
  const categoryName = useCallback(
    (id: string | null) => {
      const category = id ? categoriesById.get(id) : undefined;
      return category ? categoryPath(category, categoriesById) : null;
    },
    [categoriesById]
  );
  const { catalog: rubroCatalog, error: rubroCatalogError } =
    useMerchantCategoryCatalog();
  // Every active product, to name the product and institution filters; the
  // manual form picks among the CLP ones, like the transfers picker.
  const { institutions: allInstitutions, ...productsLoad } = useActiveProducts();
  const institutions = useMemo(
    () => onlyCurrency(allInstitutions, CLP),
    [allInstitutions]
  );

  // The rows' bounds and scope, shared by the list and the donut so both
  // always cover the same transactions. Any day of the picked month works:
  // the API reads the month off the string.
  const scopeQuery = useMemo(() => {
    const params = new URLSearchParams();
    if (hasWindow) {
      if (filters.from) params.set("from", filters.from);
      if (filters.to) params.set("to", filters.to);
    } else {
      params.set("month", `${month}-01`);
    }
    if (filters.product) params.set("productId", filters.product);
    if (filters.institution) params.set("institution", filters.institution);
    return params;
  }, [hasWindow, filters, month]);

  // The list also narrows to the selected category and rubros and the search.
  const filterQuery = useMemo(() => {
    const params = new URLSearchParams(scopeQuery);
    if (filters.category) params.set("categoryId", filters.category);
    if (filters.rubro) params.set("rubro", filters.rubro.join(","));
    if (filters.q) params.set("q", filters.q);
    return params.toString();
  }, [scopeQuery, filters]);
  // The donut leaves out the search and the filter on what it charts, so it
  // keeps every slice and highlights the selected ones.
  const dimension = filters.by ?? "category";
  const spendQuery = useMemo(() => {
    const params = new URLSearchParams(scopeQuery);
    if (dimension === "rubro") {
      params.set("dimension", dimension);
      if (filters.category) params.set("categoryId", filters.category);
    } else if (filters.rubro) {
      params.set("rubro", filters.rubro.join(","));
    }
    return params.toString();
  }, [scopeQuery, dimension, filters]);
  const {
    rows: transactions,
    hasMore,
    loadedFilterQuery,
    failed,
    error: listError,
    loading: listLoading,
    reload,
    loadingMore,
    canLoadMore,
    loadMore,
  } = useTransactionPages(filterQuery, refreshKey, isTransaction);
  const spend = useCategorySpend(spendQuery, refreshKey, {
    keepPrevious: true,
  });
  // "Cargar más" and a refresh keep the current rows on screen meanwhile.
  const listLoaded = loadedFilterQuery === filterQuery;
  // So does a new search over the same scope, dimmed until its rows arrive.
  const listSearching =
    !listLoaded &&
    loadedFilterQuery !== null &&
    // A first load that failed left no rows to keep.
    !(failed === "load" && transactions.length === 0) &&
    withoutSearch(loadedFilterQuery) === withoutSearch(filterQuery);
  /** Rows are on screen: the summary and the count describe them meanwhile. */
  const rowsShown = listLoaded || listSearching;
  /** The search the shown rows answer (the new one may still be loading). */
  const shownSearch =
    loadedFilterQuery === null
      ? null
      : new URLSearchParams(loadedFilterQuery).get("q");

  /** The last load failed; with rows on screen, they may be out of date. */
  const loadFailed = listLoaded && failed === "load";
  const noRows = loadFailed && transactions.length === 0;

  const setFilters = useSetFilters(search);
  const searchBox = useUrlSearchText(filters.q ?? "", (q) => setFilters({ q }));

  /** null = "Sin categoría"; undefined = no category filter. */
  const selectedCategoryId =
    filters.category === undefined
      ? undefined
      : filters.category === UNCATEGORIZED_PARAM
        ? null
        : filters.category;
  // While another dimension loads, the donut still shows the last one.
  const shownDimension = spend.data?.dimension ?? dimension;
  // Several rubros, or a code inside a slice, highlight none.
  const selectedKey =
    shownDimension === "category"
      ? filters.category
      : filters.rubro?.length === 1
        ? filters.rubro[0]
        : undefined;
  // A slice click filters to it, or clears the filter when it is the one
  // already selected.
  const toggleSlice = (key: string | null) =>
    setFilters({
      [shownDimension]: selectedKey === spendKey(key) ? null : spendKey(key),
    });

  const productName = (id: string) =>
    allInstitutions
      .flatMap((inst) => inst.products.map((p) => ({ p, inst })))
      .find(({ p }) => p.id === id);
  const filterChips: { key: string; label: string; clear: () => void }[] = [];
  if (filters.category) {
    filterChips.push({
      key: "category",
      label: `Categoría: ${
        selectedCategoryId === null
          ? UNCATEGORIZED_NAME
          : (categoryName(filters.category) ?? "Categoría")
      }`,
      clear: () => setFilters({ category: null }),
    });
  }
  if (filters.rubro) {
    filterChips.push({
      key: "rubro",
      label: `Rubro: ${rubroFilterText(filters.rubro, rubroCatalog)}`,
      clear: () => setFilters({ rubro: null }),
    });
  }
  if (hasWindow) {
    const label =
      filters.from && filters.to
        ? `${formatPlainDateEs(filters.from)} al ${formatPlainDateEs(filters.to)}`
        : filters.from
          ? `Desde ${formatPlainDateEs(filters.from)}`
          : `Hasta ${formatPlainDateEs(filters.to!)}`;
    filterChips.push({
      key: "window",
      label: `Fechas: ${label}`,
      clear: () => setFilters({ from: null, to: null }),
    });
  }
  if (filters.product) {
    const found = productName(filters.product);
    filterChips.push({
      key: "product",
      label: `Producto: ${
        found ? `${found.inst.name} · ${found.p.name}` : "Producto"
      }`,
      clear: () => setFilters({ product: null }),
    });
  }
  if (filters.institution) {
    const name = allInstitutions.find(
      (inst) => inst.slug === filters.institution
    )?.name;
    filterChips.push({
      key: "institution",
      label: `Institución: ${name ?? filters.institution}`,
      clear: () => setFilters({ institution: null }),
    });
  }
  const periodLabel = hasWindow ? "del período" : "del mes";
  // The summary sums the rows loaded so far ("Cargar más" adds more), unlike
  // the donut, which covers the whole scope.
  const loadedLabel =
    transactions.length === 0
      ? periodLabel
      : transactions.length === 1
        ? "en la transacción cargada"
        : `en las ${transactions.length} transacciones cargadas`;
  /** A summary figure, or a placeholder until the first page arrives. */
  const summaryValue = (value: number) =>
    noRows ? "Sin cargar" : rowsShown ? formatCLP(value) : "...";

  const handleAdd = async () => {
    if (!description.trim()) {
      setFormError("Escribe una descripción");
      return;
    }
    const parsedAmount = parseClpInput(amount);
    if (!parsedAmount.ok) {
      setFormError(CLP_INPUT_ERRORS[parsedAmount.reason]);
      return;
    }

    const signedAmount = (isExpense ? -1 : 1) * Math.abs(parsedAmount.value);

    setFormError(null);
    setSaving(true);
    try {
      const res = await fetch("/api/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          description,
          amount: signedAmount,
          transactionDate,
          // Optional; when none is picked the route resolves the manual product.
          ...(productId && { productId }),
          // Optional; the detail panel edits the rest of the location.
          ...(place.trim() && { location: { name: place } }),
        }),
      });

      if (res.ok) {
        setDescription("");
        setPlace("");
        setAmount("");
        setProductId("");
        refresh();
      } else {
        setFormError("No se pudo agregar el movimiento");
      }
    } catch {
      setFormError("No se pudo agregar el movimiento");
    } finally {
      setSaving(false);
    }
  };

  const recategorize = async (id: string, categoryId: string) => {
    setRecategorizeFailed(false);
    try {
      const res = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ categoryId: categoryId || null }),
      });
      if (!res.ok) throw new Error("failed");
      refresh();
    } catch {
      setRecategorizeFailed(true);
    }
  };

  // Peso totals over CLP rows only: a USD amount is not pesos. Rows an
  // internal transfer links are the user's money changing product: skipped.
  const {
    expenses: totalExpenses,
    income: totalIncome,
    otherCurrencyCount,
    internalTransferCount,
  } = clpTotals(transactions);

  const getValue = useCallback(
    (txn: Transaction, key: TransactionSortKey): string | number | null => {
      switch (key) {
        case "fecha":
          return txn.transactionDate; // ISO strings sort correctly as strings.
        case "descripcion":
          return txn.description;
        case "categoria":
          return categoryName(txn.categoryId) ?? "";
        case "fuente":
          return txn.source;
        case "monto":
          return txn.amount;
      }
    },
    [categoryName]
  );

  // The chart is net, whole-period and converted; the cards are none of those.
  const chart = spend.stale ? null : spend.data;
  const chartDiffers = [
    chart && isNetOfRefunds(chart) && "descuenta las devoluciones",
    filters[shownDimension] &&
      (shownDimension === "rubro"
        ? "muestra todos los rubros"
        : "muestra todas las categorías"),
    hasMore && "suma también las transacciones que faltan por cargar",
    chart?.convertedExpenses && chart.currency === CLP
      ? "convierte a pesos los gastos en otras monedas"
      : otherCurrencyCount > 0 && chart?.currency !== CLP && `está en ${chart?.currency}`,
    shownSearch && "no aplica la búsqueda",
  ].filter((reason): reason is string => Boolean(reason));

  const { sorted, sort, toggleSort } = useSortableData(transactions, getValue);
  // Bridge the generic header's string key to our typed key union.
  const handleSort = (key: string) => toggleSort(key as TransactionSortKey);

  return (
    <div className="space-y-6">
      {/* Summary */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Gastos {loadedLabel}</CardDescription>
            <CardTitle className="text-xl text-red-600">
              {summaryValue(Math.abs(totalExpenses))}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Ingresos {loadedLabel}</CardDescription>
            <CardTitle className="text-xl text-green-600">
              {summaryValue(totalIncome)}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Neto {loadedLabel}</CardDescription>
            <CardTitle className="text-xl">
              {summaryValue(totalIncome + totalExpenses)}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>
      {otherCurrencyCount > 0 && (
        <p className="text-sm text-muted-foreground">
          {otherCurrencyCount === 1
            ? "1 movimiento en otra moneda no se suma a estos totales."
            : `${otherCurrencyCount} movimientos en otras monedas no se suman a estos totales.`}
        </p>
      )}
      {internalTransferCount > 0 && (
        <p className="text-sm text-muted-foreground">
          {internalTransferCount === 1
            ? "1 transferencia interna no se suma a estos totales."
            : `${internalTransferCount} transferencias internas no se suman a estos totales.`}
        </p>
      )}
      {rowsShown && !noRows && chart && chartDiffers.length > 0 && (
        <p className="text-sm text-muted-foreground">
          Gastos e Ingresos son montos brutos de la lista. El gráfico por{" "}
          {shownDimension === "rubro" ? "rubro" : "categoría"}, en cambio,{" "}
          {REASONS.format(chartDiffers)}.
        </p>
      )}

      {/* Add transaction form */}
      <Card>
        <CardHeader>
          <CardTitle>Agregar movimiento</CardTitle>
          <CardDescription>
            Registra un gasto o un ingreso manualmente (equivale a agregar una
            fila en &quot;Inputs&quot;)
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-48 flex-1">
              <label className="mb-1 block text-sm text-muted-foreground">
                Descripcion
              </label>
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Ej: Supermercado"
              />
            </div>
            <div>
              <label className="mb-1 block text-sm text-muted-foreground">
                Tipo
              </label>
              <div className="flex gap-1">
                <Button
                  type="button"
                  variant={isExpense ? "default" : "outline"}
                  onClick={() => setIsExpense(true)}
                >
                  Gasto
                </Button>
                <Button
                  type="button"
                  variant={isExpense ? "outline" : "default"}
                  onClick={() => setIsExpense(false)}
                >
                  Ingreso
                </Button>
              </div>
            </div>
            <div className="w-36">
              <label
                htmlFor="expense-amount"
                className="mb-1 block text-sm text-muted-foreground"
              >
                Monto (CLP)
              </label>
              <ClpInput
                id="expense-amount"
                value={amount}
                onValueChange={setAmount}
                placeholder="15.000"
              />
            </div>
            <div className="w-44">
              <label className="mb-1 block text-sm text-muted-foreground">
                Lugar (opcional)
              </label>
              <Input
                value={place}
                onChange={(e) => setPlace(e.target.value)}
                placeholder="Ej: Tienda de ejemplo"
                maxLength={LOCATION_TEXT_MAX_LENGTH}
              />
            </div>
            <div className="w-56">
              <label className="mb-1 block text-sm text-muted-foreground">
                Producto (opcional)
              </label>
              <ProductSelect
                value={productId}
                onChange={setProductId}
                institutions={institutions}
                emptyLabel="Producto manual"
              />
            </div>
            <div className="w-40">
              <label className="mb-1 block text-sm text-muted-foreground">
                Fecha
              </label>
              <Input
                type="date"
                value={transactionDate}
                onChange={(e) => setTransactionDate(e.target.value)}
              />
            </div>
            <Button onClick={handleAdd} disabled={saving}>
              {saving ? "Guardando..." : "Agregar"}
            </Button>
          </div>
          {formError && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {formError}
            </p>
          )}
          {productsLoad.error != null && (
            <LoadError
              className="mt-3"
              error={productsLoad.error}
              onRetry={productsLoad.reload}
            >
              No se pudieron cargar los productos.
            </LoadError>
          )}
        </CardContent>
      </Card>

      {/* CSV Import */}
      <CsvImport onImported={refresh} />

      {filterChips.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-2"
          aria-label="Filtros activos"
        >
          {filterChips.map((chip) => (
            <Badge key={chip.key} variant="secondary" className="gap-1 pr-1">
              {chip.label}
              <button
                type="button"
                onClick={chip.clear}
                className="rounded-sm p-0.5 hover:bg-muted-foreground/20"
                aria-label={`Quitar filtro ${chip.label}`}
              >
                <X className="size-3" />
              </button>
            </Badge>
          ))}
          {filterChips.length > 1 && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() =>
                setFilters({
                  category: null,
                  rubro: null,
                  from: null,
                  to: null,
                  product: null,
                  institution: null,
                })
              }
            >
              Limpiar filtros
            </Button>
          )}
        </div>
      )}

      {/* Spending per category or rubro over the list's scope */}
      <Card>
        <CardHeader>
          <CardTitle>
            Gastos por {dimension === "rubro" ? "rubro" : "categoría"}
          </CardTitle>
          <CardDescription>
            Lo gastado {periodLabel} en cada{" "}
            {dimension === "rubro"
              ? `rubro${filters.category ? " dentro de la categoría elegida" : ""}`
              : `categoría${filters.rubro ? " dentro de los rubros elegidos" : ""}`}
            , en {spend.data?.currency ?? CLP} y sin transferencias internas
            {!hasWindow && ", según el mes asignado a cada transacción"}.
            Elige {dimension === "rubro" ? "un rubro" : "una categoría"} para
            filtrar la lista.
          </CardDescription>
        </CardHeader>
        <CardContent
          aria-busy={spend.stale}
          className={cn("transition-opacity duration-200", spend.stale && "opacity-60")}
        >
          <SpendDimensionToggle
            value={dimension}
            onChange={(next) =>
              setFilters({ by: next === "rubro" ? next : null })
            }
            available={spend.data?.hasRubro || filters.rubro != null}
          />
          {spend.error ? (
            <LoadError retrying={spend.refreshing} onRetry={refresh}>
              No se pudieron cargar los gastos.
            </LoadError>
          ) : !spend.data ? (
            <p className="text-sm text-muted-foreground">Cargando...</p>
          ) : (
            <>
              <CategoryDonut
                categories={spend.data.categories}
                total={spend.data.total}
                currency={spend.data.currency}
                onSelect={toggleSlice}
                selectedId={
                  selectedKey === UNCATEGORIZED_PARAM ? null : selectedKey
                }
                net={isNetOfRefunds(spend.data)}
              />
              <SpendBreakdownNote
                parts={[spend.data]}
                dimension={shownDimension}
                currency={spend.data.currency}
              />
              <RubroCoverageNote data={spend.data} />
              {spend.data.unconvertedCount > 0 && (
                <p className="mt-3 text-xs text-muted-foreground">
                  {spend.data.unconvertedCount === 1
                    ? "1 gasto en una moneda sin tipo de cambio no se incluye."
                    : `${spend.data.unconvertedCount} gastos en monedas sin tipo de cambio no se incluyen.`}
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* Transaction list */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>Transacciones {periodLabel}</CardTitle>
              <CardDescription>
                {noRows
                  ? "Sin cargar"
                  : rowsShown
                    ? `${transactions.length} transacciones`
                    : "Cargando..."}
              </CardDescription>
            </div>
            <div className="flex w-full flex-wrap items-end gap-3 sm:w-auto">
              <SearchInput
                className="w-full sm:w-64"
                value={searchBox.text}
                onValueChange={searchBox.onChange}
                loading={searchBox.pending || listSearching}
              />
              <div className="w-full sm:w-64">
                <span
                  aria-hidden
                  className="mb-1 block text-sm text-muted-foreground"
                >
                  Rubro
                </span>
                {rubroCatalog ? (
                  <RubroFilter
                    className="max-h-24 items-center-safe overflow-y-auto"
                    catalog={rubroCatalog}
                    value={filters.rubro ?? NO_RUBROS}
                    onChange={(values) =>
                      setFilters({ rubro: values.join(",") })
                    }
                  />
                ) : (
                  <p className="flex h-9 items-center text-sm text-muted-foreground">
                    {rubroCatalogError
                      ? "No se pudo cargar la lista de rubros."
                      : "Cargando rubros..."}
                  </p>
                )}
              </div>
              <div>
                <label className="mb-1 block text-sm text-muted-foreground">
                  Mes
                </label>
                <Input
                  type="month"
                  className="w-44"
                  value={hasWindow ? "" : month}
                  onChange={(e) => {
                    // A new month replaces any from/to window.
                    setMonth(e.target.value || currentMonthInput());
                    if (hasWindow) setFilters({ from: null, to: null });
                  }}
                />
              </div>
            </div>
          </div>
        </CardHeader>
        <CardContent
          aria-busy={listSearching}
          className={cn(
            "transition-opacity duration-200",
            listSearching && "opacity-60"
          )}
        >
          {categoriesLoad.error != null && (
            <LoadError
              className="mb-3"
              error={categoriesLoad.error}
              onRetry={categoriesLoad.reload}
            >
              No se pudieron cargar las categorías.
            </LoadError>
          )}
          {recategorizeFailed && (
            <p role="alert" className="mb-3 text-sm text-destructive">
              No se pudo cambiar la categoría.
            </p>
          )}
          {loadFailed && (
            <LoadError
              className="mb-3"
              error={listError}
              retrying={listLoading}
              onRetry={reload}
            >
              {noRows
                ? "No se pudieron cargar las transacciones."
                : "No se pudieron actualizar las transacciones; lo que ves puede estar desactualizado."}
            </LoadError>
          )}
          {!rowsShown ? (
            <p className="text-muted-foreground">Cargando...</p>
          ) : noRows ? null : transactions.length === 0 ? (
            <p className="text-muted-foreground">
              {shownSearch
                ? `Sin resultados para «${shownSearch}» ${
                    hasWindow ? "en este período" : "en este mes"
                  }${
                    // The window already reads as "este período".
                    filterChips.some((chip) => chip.key !== "window")
                      ? " con estos filtros"
                      : ""
                  }.`
                : filterChips.length > 0
                  ? "No hay transacciones con estos filtros."
                  : "No hay transacciones este mes. Agrega una arriba o espera a que los scrapers importen datos."}
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead
                    label="Fecha"
                    columnKey="fecha"
                    active={sort?.key === "fecha"}
                    direction={sort?.key === "fecha" ? sort.direction : undefined}
                    onSort={handleSort}
                  />
                  <SortableTableHead
                    label="Descripcion"
                    columnKey="descripcion"
                    active={sort?.key === "descripcion"}
                    direction={
                      sort?.key === "descripcion" ? sort.direction : undefined
                    }
                    onSort={handleSort}
                  />
                  <SortableTableHead
                    label="Categoría"
                    columnKey="categoria"
                    active={sort?.key === "categoria"}
                    direction={
                      sort?.key === "categoria" ? sort.direction : undefined
                    }
                    onSort={handleSort}
                  />
                  <SortableTableHead
                    label="Fuente"
                    columnKey="fuente"
                    active={sort?.key === "fuente"}
                    direction={
                      sort?.key === "fuente" ? sort.direction : undefined
                    }
                    onSort={handleSort}
                  />
                  <SortableTableHead
                    label="Monto"
                    columnKey="monto"
                    align="right"
                    active={sort?.key === "monto"}
                    direction={sort?.key === "monto" ? sort.direction : undefined}
                    onSort={handleSort}
                  />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map((txn) => (
                  <TableRow key={txn.id} {...rowProps(txn.id)}>
                    <TableCell className="text-sm">
                      {formatPlainDateEs(txn.transactionDate)}
                    </TableCell>
                    <TableCell>
                      {txn.description}
                      {txn.isPending && <PendingBadge className="ml-2" />}
                      {txn.isInternalTransfer && (
                        <Badge variant="secondary" className="ml-2 text-xs">
                          Transferencia interna
                        </Badge>
                      )}
                    </TableCell>
                    {/* The inline select recategorizes without opening the
                        panel, so its clicks and keys must not reach the row. */}
                    <TableCell
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <CategoryPicker
                        aria-label="Categoría"
                        categories={categories}
                        value={txn.categoryId ?? ""}
                        onChange={(id) => recategorize(txn.id, id)}
                        emptyLabel="Sin categoría"
                      />
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="text-xs">
                        {txn.source}
                      </Badge>
                    </TableCell>
                    <TableCell
                      className={`text-right font-medium ${
                        txn.isInternalTransfer
                          ? "text-muted-foreground"
                          : txn.amount < 0
                            ? "text-red-600"
                            : "text-green-600"
                      }`}
                    >
                      {txn.amount < 0 ? "-" : "+"}
                      {formatAmount(txn.currency, Math.abs(txn.amount))}
                      <OriginalAmountNote
                        amount={txn.originalAmount}
                        currency={txn.originalCurrency}
                        billed={{ amount: txn.amount, currency: txn.currency }}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {listLoaded && failed === "page" && (
            <LoadError
              className="mt-4 justify-center"
              error={listError}
              retrying={loadingMore || listLoading}
              onRetry={loadMore}
            >
              No se pudieron cargar más transacciones.
            </LoadError>
          )}
          {hasMore && !(listLoaded && failed) && (
            <div className="mt-4 flex justify-center">
              <Button
                variant="outline"
                onClick={loadMore}
                disabled={!canLoadMore}
              >
                {loadingMore ? "Cargando..." : "Cargar más"}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <TransactionDetailSheet
        transactionId={selectedTxnId}
        onClose={() => selectTransaction(null)}
        onChanged={refresh}
      />
    </div>
  );
}
