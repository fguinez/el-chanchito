"use client";

// Gastos > Categorías and Gastos > Rubros: monthly spending by category (or by
// rubro) over a trailing window, as stacked bars and as a category x month
// table with the month-over-month change.
// One GET /api/categories/spend?groupBy=month feeds both. A rubro group's row
// expands to its codes, which a second request loads the first time.

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight } from "lucide-react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  CategoryStackedBars,
  formatSpendMonth,
} from "@/components/charts/category-stacked-bars";
import { SpendBreakdownNote } from "@/components/charts/spend-breakdown";
import { RubroCoverageNote } from "@/components/charts/spend-dimension";
import { LoadError } from "@/components/ui/load-error";
import { useCategorySpend } from "@/components/charts/use-category-spend";
import {
  REFUNDED_MESSAGE,
  categoryDetailHref,
  isNetOfRefunds,
  monthWindow,
  rubroCoverageOfGroups,
  rubroDetailHref,
  spendExpensesHref,
  type SpendDimension,
} from "@/lib/category-spend";
import {
  categoryMonthMatrix,
  monthOf,
  splitRefunds,
  trailingMonths,
  trailingMonthsWindow,
  trendKey,
  type SpendMatrixCell,
  type SpendMatrixRow,
} from "@/lib/category-trends";
import { cn, formatCLP, formatPercent } from "@/lib/utils";

const RANGE_OPTIONS = [6, 12, 24] as const;
type RangeMonths = (typeof RANGE_OPTIONS)[number];

const TEXTS = {
  category: { noun: "categoría", column: "Categoría", plural: "Categorías" },
  rubro: { noun: "rubro", column: "Rubro", plural: "Rubros" },
} as const;

export function SpendByMonth({
  dimension = "category",
  groupOfCode,
  refreshKey = 0,
}: {
  dimension?: SpendDimension;
  /** The rubro group slug of a code; the rubro rows expand once it is known. */
  groupOfCode?: (code: string) => string | null;
  /** Bumped to reload the figures after an edit. */
  refreshKey?: number;
}) {
  const rubro = dimension === "rubro";
  const texts = TEXTS[dimension];
  // Fixed at mount, so a page left open past midnight keeps one window.
  const [currentMonth] = useState(() => monthOf(new Date()));
  const [range, setRange] = useState<RangeMonths>(12);

  const months = useMemo(
    () => trailingMonths(currentMonth, range),
    [currentMonth, range]
  );
  // One month more than shown, so the first column has a change too.
  const query = new URLSearchParams({
    ...trailingMonthsWindow(currentMonth, range + 1),
    groupBy: "month",
    ...(rubro && { dimension }),
  }).toString();
  const spend = useCategorySpend(query, refreshKey, { keepPrevious: true });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const codes = useCategorySpend(expanded.size > 0 ? `${query}&split=1` : "", refreshKey);

  const groups = spend.data?.groups;
  const shownGroups = useMemo(
    () => groups?.filter((g) => months.includes(g.key)) ?? [],
    [groups, months]
  );
  // The table waits for its own window: stale groups would read as zeros in
  // the months they don't cover.
  const matrix = useMemo(
    () =>
      groups && !spend.stale ? categoryMonthMatrix(groups, months, currentMonth) : null,
    [groups, spend.stale, months, currentMonth]
  );
  const codeRows = useMemo(
    () =>
      codes.data?.groups
        ? categoryMonthMatrix(codes.data.groups, months, currentMonth).rows
        : null,
    [codes.data, months, currentMonth]
  );
  const expensesHref = (key: string | null, month: string) =>
    spendExpensesHref(dimension, key, monthWindow(month));
  const toggle = (group: string) =>
    setExpanded((open) => {
      const next = new Set(open);
      if (!next.delete(group)) next.add(group);
      return next;
    });

  return (
    <div className="space-y-6">
      <div className="max-w-2xl">
        <p className="text-sm text-muted-foreground">
          Gasto mensual por {texts.noun} en CLP, según la fecha de cada transacción y
          sin transferencias internas. Elige una barra o un monto para ver sus
          transacciones.
          {rubro && " Los rubros son una clasificación estándar de la red de tarjetas."}
        </p>
        {rubro && groups && (
          <RubroCoverageNote data={{ coverage: rubroCoverageOfGroups(shownGroups) }} />
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Gasto mensual por {texts.noun}</CardTitle>
          <CardDescription>
            Últimos {range} meses, incluido el mes en curso.
          </CardDescription>
          <CardAction>
            <div className="flex items-center gap-1" role="group" aria-label="Período">
              {RANGE_OPTIONS.map((option) => (
                <Button
                  key={option}
                  variant={range === option ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={range === option}
                  onClick={() => setRange(option)}
                >
                  {option} meses
                </Button>
              ))}
            </div>
          </CardAction>
        </CardHeader>
        <CardContent
          aria-busy={spend.stale}
          className={cn("transition-opacity duration-200", spend.stale && "opacity-60")}
        >
          {spend.error ? (
            <LoadError retrying={spend.refreshing} onRetry={spend.retry}>
              No se pudieron cargar los gastos por {texts.noun}.
            </LoadError>
          ) : !spend.data ? (
            <Loading />
          ) : (
            <>
              <CategoryStackedBars
                groups={shownGroups}
                currency={spend.data.currency}
                height={320}
                hrefFor={expensesHref}
                emptyMessage={`Sin gastos en los últimos ${range} meses.`}
              />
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

      <Card>
        <CardHeader>
          <CardTitle>{texts.plural} por mes</CardTitle>
          <CardDescription>
            Cada monto con su cambio respecto al mes anterior (rojo si gastaste
            más). El promedio deja fuera el mes en curso.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {spend.error ? (
            <p className="text-sm text-muted-foreground">Sin cargar</p>
          ) : !matrix ? (
            <Loading />
          ) : matrix.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {shownGroups.some(isNetOfRefunds)
                ? REFUNDED_MESSAGE
                : `Sin gastos en los últimos ${range} meses.`}
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={STICKY}>{texts.column}</TableHead>
                  {matrix.months.map((month) => (
                    <TableHead key={month} className="text-right">
                      {formatSpendMonth(month)}
                      {month === currentMonth && (
                        <span className="block text-xs font-normal text-muted-foreground">
                          en curso
                        </span>
                      )}
                    </TableHead>
                  ))}
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Promedio</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {matrix.rows.map((row) => {
                  const group = groupOfCode ? row.categoryId : null;
                  const open = group !== null && expanded.has(group);
                  return (
                    <Fragment key={trendKey(row.categoryId)}>
                      <MatrixRow
                        row={row}
                        dimension={dimension}
                        expensesHref={expensesHref}
                        indent={rubro ? "group" : undefined}
                        toggle={
                          group !== null
                            ? { open, onToggle: () => toggle(group) }
                            : undefined
                        }
                      />
                      {open && (
                        <CodeRows
                          row={row}
                          codes={
                            codeRows?.filter(
                              (c) => c.categoryId && groupOfCode?.(c.categoryId) === group
                            ) ?? null
                          }
                          load={codes}
                          settled={!spend.refreshing && !codes.refreshing}
                          expensesHref={expensesHref}
                        />
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
              <TableFooter className="bg-muted">
                <TableRow className="hover:bg-transparent">
                  <TableCell className={cn(STICKY, "bg-muted font-medium")}>
                    Total
                  </TableCell>
                  {matrix.totals.cells.map((cell) => (
                    <TableCell key={cell.month} className="text-right align-top">
                      <Amount cell={cell} />
                    </TableCell>
                  ))}
                  <Summary total={matrix.totals.total} average={matrix.totals.average} />
                </TableRow>
              </TableFooter>
            </Table>
          )}
          {matrix && spend.data && (
            <SpendBreakdownNote
              parts={shownGroups}
              dimension={dimension}
              currency={spend.data.currency}
              byMonth
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** The category column stays in view while the months scroll sideways. */
const STICKY = "sticky left-0 z-10 bg-card";

type HrefFor = (key: string | null, month: string) => string;

function MatrixRow({
  row,
  dimension,
  expensesHref,
  indent,
  toggle,
}: {
  row: SpendMatrixRow;
  dimension: SpendDimension;
  expensesHref: HrefFor;
  /** Where the name starts in a table with expandable rows. */
  indent?: "group" | "code";
  /** Shows the row's codes; without it the row does not expand. */
  toggle?: { open: boolean; onToggle: () => void };
}) {
  const detailHref = dimension === "rubro" ? rubroDetailHref : categoryDetailHref;
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className={cn(STICKY, "max-w-48 font-medium")}>
        <div className={cn(indent && "flex items-center", indent === "code" && "pl-7")}>
          {toggle ? (
            <Button
              variant="ghost"
              size="icon-xs"
              className="mr-1 text-muted-foreground"
              aria-expanded={toggle.open}
              aria-label={`Códigos de ${row.name}`}
              onClick={toggle.onToggle}
            >
              {toggle.open ? <ChevronDown /> : <ChevronRight />}
            </Button>
          ) : (
            indent === "group" && <span aria-hidden className="mr-1 size-6 shrink-0" />
          )}
          <Link
            href={detailHref(row.categoryId)}
            scroll={dimension === "category"}
            className={cn(
              "inline-flex min-w-0 items-center gap-2 rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring",
              row.categoryId === null && "text-muted-foreground",
              indent === "code" && "font-normal"
            )}
          >
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-sm"
              style={{ backgroundColor: row.color }}
            />
            {/* A code's name can end in what tells it apart (its MCC). */}
            <span className={indent === "code" ? "whitespace-normal" : "truncate"}>
              {row.name}
            </span>
          </Link>
        </div>
      </TableCell>
      {row.cells.map((cell) => (
        <TableCell key={cell.month} className="text-right align-top">
          {cell.amount > 0 ? (
            <Link
              href={expensesHref(row.categoryId, cell.month)}
              className="rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Amount cell={cell} />
            </Link>
          ) : (
            <Amount cell={cell} />
          )}
        </TableCell>
      ))}
      <Summary total={row.total} average={row.average} />
    </TableRow>
  );
}

/** An expanded group's codes, and what refunds took off them, so the lines add
 *  up to the group's row. */
function CodeRows({
  row,
  codes,
  load,
  settled,
  expensesHref,
}: {
  row: SpendMatrixRow;
  codes: SpendMatrixRow[] | null;
  load: ReturnType<typeof useCategorySpend>;
  /** False while the row and its codes may be from before and after an edit,
   *  when their difference says nothing about refunds. */
  settled: boolean;
  expensesHref: HrefFor;
}) {
  if (!codes) {
    return (
      <TableRow className="hover:bg-transparent">
        <TableCell colSpan={row.cells.length + 3} className="pl-9 text-muted-foreground">
          {load.error ? (
            <LoadError retrying={load.refreshing} onRetry={load.retry}>
              No se pudieron cargar los códigos.
            </LoadError>
          ) : (
            "Cargando..."
          )}
        </TableCell>
      </TableRow>
    );
  }
  const refunds = settled ? splitRefunds(row, codes) : null;
  const refund = (amount: number) =>
    amount < 0 ? `-${formatCLP(Math.round(-amount))}` : "-";
  return (
    <>
      {codes.map((code) => (
        <MatrixRow
          key={code.categoryId}
          row={code}
          dimension="rubro"
          expensesHref={expensesHref}
          indent="code"
        />
      ))}
      {refunds && (
        <TableRow className="text-muted-foreground hover:bg-transparent">
          <TableCell className={cn(STICKY, "pl-9")}>Devoluciones e ingresos</TableCell>
          {refunds.cells.map((cell) => (
            <TableCell key={cell.month} className="text-right align-top tabular-nums">
              {refund(cell.amount)}
            </TableCell>
          ))}
          <TableCell className="text-right align-top tabular-nums">
            {refund(refunds.total)}
          </TableCell>
          <TableCell className="text-right align-top tabular-nums">
            {refunds.average === null ? "-" : refund(refunds.average)}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/** A month's amount over its change from the month before. */
function Amount({ cell }: { cell: SpendMatrixCell }) {
  return (
    <span className="inline-flex flex-col items-end">
      <span
        className={cn(
          "tabular-nums",
          cell.amount > 0 ? "" : "text-muted-foreground"
        )}
      >
        {cell.amount > 0 ? formatCLP(Math.round(cell.amount)) : "-"}
      </span>
      <Change change={cell.change} />
    </span>
  );
}

/** The change from the month before; more spending reads red, less green. */
function Change({ change }: { change: number | null }) {
  if (change === null) return null;
  const up = change > 0;
  const Icon = up ? ArrowUp : ArrowDown;
  const direction = change === 0 ? "Sin cambio" : up ? "Sube" : "Baja";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 text-xs tabular-nums",
        change === 0
          ? "text-muted-foreground"
          : up
            ? "text-red-600"
            : "text-green-600"
      )}
    >
      {change !== 0 && <Icon className="size-3" aria-hidden />}
      <span className="sr-only">{direction} </span>
      {formatPercent(Math.abs(change))}
    </span>
  );
}

function Summary({ total, average }: { total: number; average: number | null }) {
  return (
    <>
      <TableCell className="text-right align-top font-medium tabular-nums">
        {formatCLP(Math.round(total))}
      </TableCell>
      <TableCell className="text-right align-top tabular-nums text-muted-foreground">
        {average === null ? "-" : formatCLP(Math.round(average))}
      </TableCell>
    </>
  );
}

function Loading() {
  return <p className="text-sm text-muted-foreground">Cargando...</p>;
}
