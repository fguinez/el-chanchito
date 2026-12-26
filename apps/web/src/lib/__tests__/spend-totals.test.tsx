// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ExpensesPage from "@/app/(dashboard)/expenses/page";
import { CategoryDetailSheet } from "@/components/categories/CategoryDetailSheet";
import { CategoryTrendsCard } from "@/components/dashboard/CategoryTrendsCard";
import { SpendByMonth } from "@/components/expenses/SpendByMonth";
import { CategorySpendCard } from "@/components/institutions/category-spend-card";
import {
  groupSpend,
  summarizeSpend,
  type SpendCategoryInfo,
  type SpendRow,
} from "@/lib/category-spend";
import { monthOf, shiftMonth } from "@/lib/category-trends";

// What each spending page says next to a total that differs from another one,
// against a stubbed API and router. Every name and amount is synthetic.

const FOOD = "11111111-1111-4111-8111-111111111111";
const MONTH = monthOf(new Date());
const LAST = shiftMonth(MONTH, -1);

const nav = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), replace: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: () => "/expenses",
    useSearchParams: () => new URLSearchParams(nav.query),
  };
});

const info = new Map<string, SpendCategoryInfo>([
  [FOOD, { id: FOOD, name: "Comida", color: "#ff0000" }],
]);

let rows: SpendRow[] = [];
let listed: { amount: number; currency: string }[] = [];
let currency = "CLP";
let dimension = "category";
let failing = false;

const row = (key: string | null, amount: number, month = MONTH, converted = false): SpendRow => ({
  key,
  amount,
  month,
  productId: "product",
  institutionSlug: "banco-uno",
  converted,
});

function answer({ pathname, searchParams }: URL): unknown {
  if (pathname === "/api/merchant-categories") return { groups: [], codes: [] };
  if (pathname === "/api/institutions") return { institutions: [] };
  if (pathname === "/api/transactions") {
    return listed.map((t, i) => ({
      id: `txn-${i}`,
      description: "MOVIMIENTO DE PRUEBA",
      transactionDate: `${MONTH}-01`,
      createdAt: `${MONTH}-01T00:00:00.000Z`,
      source: "test",
      ...t,
    }));
  }
  if (pathname !== "/api/categories/spend") return [];
  if (failing) throw new Error("synthetic failure");
  const category = searchParams.get("categoryId");
  const scoped = rows.filter((r) => !category || (r.key ?? "none") === category);
  const groupBy = searchParams.get("groupBy");
  return {
    ...summarizeSpend(scoped, info),
    dimension,
    currency,
    hasRubro: dimension === "rubro",
    groups: groupBy === "month" ? groupSpend(scoped, info, "month") : [],
    unconvertedCount: 0,
    unconvertedIncomeCount: 0,
  };
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.animate ??= (() => ({})) as unknown as Element["animate"];
  window.matchMedia ??= (() => ({ matches: true })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  nav.query = "";
  listed = [];
  currency = "CLP";
  dimension = "category";
  failing = false;
  rows = [row(FOOD, -100_000), row(FOOD, 30_000), row(null, -60_000), row(null, 5_000)];
  vi.stubGlobal("fetch", async (path: string) =>
    Response.json(answer(new URL(path, "https://dashboard.example")))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const NET = "Gasto neto total $130.000: $160.000 brutos menos $30.000 en devoluciones de la misma categoría.";

describe("Gastos", () => {
  it("breaks the chart's total down to its gross expenses", async () => {
    render(<ExpensesPage />);

    expect(await screen.findByText(NET)).toBeTruthy();
    expect(screen.getByText("gasto neto")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Desglose del gasto neto", hidden: true });
    expect(within(table).getAllByRole("row", { hidden: true }).map((r) => r.textContent)).toEqual([
      "CategoríaBrutoDevueltoNeto",
      "Comida$100.000-$30.000$70.000",
      "Sin categoría$60.000-$60.000",
      "Total$160.000-$30.000$130.000",
    ]);
    expect(screen.getByText("No se descuentan $5.000 en ingresos sin categoría.")).toBeTruthy();
  });

  it("says why the cards differ from the chart", async () => {
    rows.push(row(FOOD, -10_000, MONTH, true));
    listed = [
      { amount: -100_000, currency: "CLP" },
      { amount: -10, currency: "USD" },
    ];
    nav.query = `category=${FOOD}`;
    render(<ExpensesPage />);

    expect(
      await screen.findByText(
        "Gastos e Ingresos son montos brutos de la lista. El gráfico por categoría, en cambio, descuenta las devoluciones, muestra todas las categorías y convierte a pesos los gastos en otras monedas."
      )
    ).toBeTruthy();
    expect(
      screen.getByText("Incluye $10.000 de gastos en otras monedas, al tipo de cambio actual.")
    ).toBeTruthy();
  });

  const reasons = () => screen.findByText(/^Gastos e Ingresos son montos brutos/);

  it("never says it converts what has no exchange rate", async () => {
    listed = [{ amount: -10, currency: "EUR" }];
    render(<ExpensesPage />);

    expect((await reasons()).textContent).toMatch(/en cambio, descuenta las devoluciones\.$/);
  });

  it("tells a chart in the product's own currency, the search and the pages to come", async () => {
    currency = "USD";
    listed = Array.from({ length: 51 }, () => ({ amount: -10, currency: "USD" }));
    nav.query = "q=prueba";
    render(<ExpensesPage />);

    expect((await reasons()).textContent).toMatch(
      /descuenta las devoluciones, suma también las transacciones que faltan por cargar, está en USD y no aplica la búsqueda\.$/
    );
  });

  it("names every rubro when one is chosen", async () => {
    dimension = "rubro";
    nav.query = "rubro=restaurantes&by=rubro";
    listed = [{ amount: -100_000, currency: "CLP" }];
    render(<ExpensesPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Rubro" }));
    await waitFor(async () =>
      expect((await reasons()).textContent).toMatch(/por rubro, en cambio, .*muestra todos los rubros\.$/)
    );
  });

  it("does not describe a chart that failed to load", async () => {
    failing = true;
    listed = [{ amount: -100_000, currency: "CLP" }];
    nav.query = `category=${FOOD}`;
    render(<ExpensesPage />);

    await screen.findByText("MOVIMIENTO DE PRUEBA");
    expect(await screen.findByText(/No se pudieron cargar los gastos/)).toBeTruthy();
    expect(screen.queryByText(/montos brutos/)).toBeNull();
  });

  it("says which month it charts", async () => {
    render(<ExpensesPage />);

    expect(await screen.findByText(/según el mes asignado a cada transacción/)).toBeTruthy();
  });

  it("tells income without a category even when no refund was subtracted", async () => {
    rows = [row(FOOD, -100_000), row(null, 30_000)];
    render(<ExpensesPage />);

    expect(await screen.findByText("No se descuentan $30.000 en ingresos sin categoría.")).toBeTruthy();
    expect(screen.queryByText("Ver desglose")).toBeNull();
  });

  it("tells expenses that were all refunded from no expenses", async () => {
    rows = [row(FOOD, -40_000), row(FOOD, 40_000)];
    render(<ExpensesPage />);

    expect(await screen.findByText(/^Las devoluciones cubren todos los gastos/)).toBeTruthy();
    expect(screen.queryByText(/^Sin gastos/)).toBeNull();
  });

  it("adds nothing when every total agrees", async () => {
    rows = [row(FOOD, -100_000)];
    listed = [{ amount: -100_000, currency: "CLP" }];
    render(<ExpensesPage />);

    expect(await screen.findByText("gastado")).toBeTruthy();
    await screen.findByText("MOVIMIENTO DE PRUEBA");
    expect(screen.queryByText(/brutos/)).toBeNull();
    expect(screen.queryByText("Ver desglose")).toBeNull();
  });
});

describe("a refund in a later month", () => {
  beforeEach(() => {
    rows = [row(FOOD, -100_000, LAST), row(FOOD, 20_000)];
  });
  const CARRIED =
    "$20.000 en devoluciones o ingresos superan el gasto mostrado de su mes y no se descuentan.";

  it("is told under the month table, whose totals it does not lower", async () => {
    render(<SpendByMonth />);

    const link = await screen.findByRole("link", { name: "Comida" });
    const cells = within(link.closest("tr")!);
    expect(cells.getAllByText("$100.000")).toHaveLength(2);
    expect(screen.getByText(CARRIED)).toBeTruthy();
  });

  it("explains why Total and Por mes differ on a product", async () => {
    render(<CategorySpendCard scope={{ productId: FOOD }} />);

    expect(await screen.findByText(/^Gasto neto total \$80\.000: \$100\.000 brutos/)).toBeTruthy();
    expect(screen.getByText("gasto neto")).toBeTruthy();
    expect(screen.queryByText(CARRIED)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Por mes" }));
    expect(await screen.findByText(CARRIED)).toBeTruthy();
    expect(screen.queryByText(/^Gasto neto total/)).toBeNull();
  });

  it("is told apart from the refunds of the same month", async () => {
    rows.push(row(FOOD, 10_000, LAST));
    render(<SpendByMonth />);

    expect(
      await screen.findByText(
        "Gasto neto total $90.000: $100.000 brutos menos $10.000 en devoluciones de la misma categoría en el mismo mes."
      )
    ).toBeTruthy();
    expect(screen.getByText(`Otros ${CARRIED}`)).toBeTruthy();
  });
});

describe("the month tabs", () => {
  it("tell expenses that were all refunded from no expenses", async () => {
    rows = [row(FOOD, -40_000), row(FOOD, 40_000)];
    render(<SpendByMonth />);

    // The bars and the table.
    expect(await screen.findAllByText(/^Las devoluciones cubren todos los gastos/)).toHaveLength(2);
    expect(screen.queryByText(/^Sin gastos/)).toBeNull();
  });
});

describe("Inicio", () => {
  it("breaks its month down too", async () => {
    render(<CategoryTrendsCard />);

    expect(await screen.findByText(NET)).toBeTruthy();
  });
});

describe("the panel", () => {
  const NOTE =
    "Fuera de los paneles de detalle, el gasto «Sin categoría» es bruto: no descuenta estos ingresos.";

  it("says that Sin categoría is gross elsewhere", async () => {
    nav.query = "category=none&period=3m";
    render(<CategoryDetailSheet categories={[]} refreshKey={0} />);

    expect(await screen.findByText("$55.000")).toBeTruthy();
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it("says how much of its expenses is converted", async () => {
    rows.push(row(FOOD, -10_000, MONTH, true));
    nav.query = `category=${FOOD}&period=3m`;
    const category = { id: FOOD, name: "Comida", color: null, icon: null, parentId: null };
    render(<CategoryDetailSheet categories={[category as never]} refreshKey={0} />);

    await waitFor(() => expect(screen.getByText("$110.000")).toBeTruthy());
    expect(screen.getByText(/^Incluye \$10\.000 de gastos en otras monedas/)).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
