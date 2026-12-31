// @vitest-environment jsdom
import type { ComponentType } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "@/app/(dashboard)/page";
import HistoryPage from "@/app/(dashboard)/history/page";
import BudgetPage from "@/app/(dashboard)/budget/page";
import TransfersPage from "@/app/(dashboard)/transfers/page";
import ExpensesPage from "@/app/(dashboard)/expenses/page";
import MonthlyCategoriesPage from "@/app/(dashboard)/expenses/categories/page";
import MonthlyRubrosPage from "@/app/(dashboard)/expenses/rubros/page";
import MonitorsPage from "@/app/(dashboard)/monitors/page";
import MonitorDetailPage from "@/app/(dashboard)/monitors/[id]/page";
import InstitutionsPage from "@/app/(dashboard)/institutions/page";
import InstitutionPage from "@/app/(dashboard)/institutions/[institution]/page";
import ProductPage from "@/app/(dashboard)/institutions/[institution]/[product]/page";
import CategoriesPage from "@/app/(dashboard)/categories/page";
import AutomationsPage from "@/app/(dashboard)/automations/page";
import CredentialsPage from "@/app/(dashboard)/credentials/page";
import DashboardError from "@/app/(dashboard)/error";
import { AutomationPreview } from "@/components/automations/AutomationPreview";
import { MonitorForm } from "@/components/monitors/MonitorForm";
import { TransactionDetailSheet } from "@/components/transactions/transaction-detail-sheet";
import { API_TIMEOUT_MS, withTimeout } from "@/lib/api-json";
import { formatLocalDate } from "@/lib/monitors/dates";

// Every page against an API that fails in every way it can. A page must say
// what it could not load and offer to retry; it must not break, nor show a
// zero or an empty list in place of the owner's money. All data is synthetic.

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => router,
  useSearchParams: () => searchParams,
  useParams: () => ({ id: "m1", institution: "banco", product: "cuenta" }),
}));
const router = { push: vi.fn(), replace: vi.fn() };
const searchParams = new URLSearchParams();

type Reply = () => Promise<Response>;

const json = (body: unknown, status = 200): Reply => () =>
  Promise.resolve(Response.json(body, { status }));
const raw = (body: string, status: number, type: string): Reply => () =>
  Promise.resolve(new Response(body, { status, headers: { "content-type": type } }));

const FAILURES: Record<string, Reply> = {
  "HTTP 500 with JSON": json({ error: "Internal error" }, 500),
  "HTTP 500 with HTML": raw("<html><body>Error</body></html>", 500, "text/html"),
  "HTTP 401": json({ error: "No autenticado" }, 401),
  "a network failure": () => Promise.reject(new TypeError("Failed to fetch")),
  "an empty body": raw("", 200, "application/json"),
  "a truncated body": raw('[{"id":"1"', 200, "application/json"),
  "a body of another shape": json({}),
  "a null body": json(null),
};

const SNAPSHOT = {
  id: "s1",
  snapshotDate: "2026-10-01",
  patrimonio: 2500000,
  deuda: 1000000,
  ahorro: 1500000,
  fintualBalance: null,
  mercadopagoBalance: null,
  banchileSavings: null,
  notes: null,
  source: "legacy",
  periodSavings: null,
  monthsBetween: null,
  monthlyRate: null,
};
const EXPENSE = {
  id: "e1",
  name: "Arriendo",
  kind: "fixed",
  amount: 1000000,
  isShared: false,
  sharedRatio: null,
  activeFrom: null,
  activeTo: null,
};
const TRANSFER = {
  id: "t1",
  description: "Traspaso",
  amount: 999999,
  fromProductId: null,
  toProductId: null,
  fromProduct: null,
  toProduct: null,
  fromTransactionId: null,
  toTransactionId: null,
  fromTransaction: null,
  toTransaction: null,
  transferDate: "2026-10-01",
  status: "pending",
  autoLinked: false,
  notes: null,
};
const TRANSACTION = {
  id: "x1",
  description: "Supermercado",
  amount: -1235,
  transactionDate: "2026-10-01",
  scheduledMonth: null,
  source: "manual",
  currency: "CLP",
  isInternalTransfer: false,
  isPending: false,
  notes: null,
  originalAmount: null,
  originalCurrency: null,
  categoryId: "c1",
};
const INSTITUTION = {
  id: "i1",
  slug: "banco",
  name: "Banco de ejemplo",
  kind: "bank",
  country: null,
  url: null,
  products: [],
  subtotals: {
    byCurrency: [],
    clp: 0,
    patrimonioClp: 0,
    deudaClp: 0,
    convertible: true,
  },
};
const MONITOR = {
  id: "m1",
  name: "Monitor de ejemplo",
  description: null,
  currency: "CLP",
  expression: "1000000",
  displayExpression: "1000000",
  thresholds: [],
  display: { chart: "line", show_margin: false },
  isActive: true,
  evaluation: {
    status: "ok",
    value: 1000000,
    margin: null,
    thresholds: [],
    references: [],
    noDataReason: null,
  },
  history: [],
  adjustments: [],
  adjustmentTotals: [],
  references: [],
};
const TRANSACTION_DETAIL = {
  ...TRANSACTION,
  id: "x1",
  productId: "p1",
  customDescription: null,
  displayDescription: "Supermercado",
  accountingDate: null,
  externalId: null,
  isManuallyCategorized: false,
  location: null,
  locationIsManual: false,
  createdAt: "2026-10-01T12:00:00Z",
  updatedAt: "2026-10-01T12:00:00Z",
  product: {
    id: "p1",
    name: "Cuenta de ejemplo",
    kind: "checking_account",
    slug: "cuenta",
    currency: "CLP",
  },
  institution: { id: "i1", name: "Banco de ejemplo", slug: "banco" },
  category: null,
  transfer: null,
  billing: null,
  merchantCategoryCode: null,
  merchantCategoryLabel: null,
  assignedMerchantCategoryCode: null,
  assignedMerchantCategoryLabel: null,
  assignedMerchantCategoryIsManual: false,
  assignedMerchantCategoryAutomation: null,
};
const SPEND = {
  from: null,
  to: null,
  month: null,
  currency: "CLP",
  dimension: "category",
  groupBy: "none",
  categories: [],
  total: 0,
  unconvertedCount: 0,
  unconvertedIncomeCount: 0,
};

/** The healthy API: what every GET answers unless a test breaks it. */
const HEALTHY: Record<string, unknown> = {
  "/api/monitors": { monitors: [MONITOR] },
  "/api/monitors/m1": MONITOR,
  "/api/scrapers": [
    {
      method: "web",
      institution: "banco",
      institution_name: "Banco de ejemplo",
      started_at: "2026-10-01T12:00:00Z",
      finished_at: "2026-10-01T12:01:00Z",
      status: "success",
      transactions_imported: 0,
      error_message: null,
    },
  ],
  "/api/scrapers/login": { scrapers: [] },
  "/api/scrapers/available": { scrapers: [] },
  "/api/categories": [
    { id: "c1", name: "Comida", parentId: null, color: null, transactionCount: 0 },
  ],
  "/api/categories/spend": SPEND,
  "/api/categories/suggestions": { suggestions: [] },
  "/api/wealth": [SNAPSHOT],
  "/api/fixed-expenses": [EXPENSE],
  "/api/budget-settings": { monthlyIncome: 2500000 },
  "/api/transfers": [TRANSFER],
  "/api/transfers/suggestions": { suggestions: [], autoLinked: [] },
  "/api/institutions": {
    institutions: [INSTITUTION],
    totals: { patrimonioClp: 0, deudaClp: 0, netClp: 0 },
  },
  "/api/institutions/banco": { institution: INSTITUTION },
  "/api/transactions": [TRANSACTION],
  "/api/transactions/x1": TRANSACTION_DETAIL,
  "/api/automations": [],
  "/api/automations/options": {
    products: [],
    institutions: [],
    currencies: [],
    locations: { countries: [], cities: [] },
  },
  "/api/merchant-categories": { codes: [], groups: [] },
  "/api/credentials": {
    serviceReachable: true,
    keyAvailable: true,
    keyPublished: true,
    keyMismatch: false,
    canSave: true,
    saveBlocked: null,
    key: null,
    institutions: [],
  },
};

/** Replies by "GET /api/…" (or another method); the rest is healthy. */
let broken: Record<string, Reply>;
let calls: string[];

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= () => ({ matches: true }) as MediaQueryList;
});

beforeEach(() => {
  broken = {};
  calls = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
    const path = input.split("?")[0];
    const key = `${init.method ?? "GET"} ${path}`;
    calls.push(key);
    const reply = broken[key]?.() ?? json(HEALTHY[path] ?? {})();
    // Like the real one, an aborted request rejects.
    return new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError"))
      );
      reply.then(resolve, reject);
    });
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pageText = () => document.body.textContent ?? "";
const alertWith = (text: string) =>
  waitFor(() => {
    const alert = screen
      .getAllByRole("alert")
      .find((element) => element.textContent?.includes(text));
    if (!alert) throw new Error(`No alert with "${text}"`);
    return alert;
  });
const retryOf = (alert: HTMLElement) => {
  const button = alert.parentElement?.querySelector("button");
  if (!button) throw new Error("No retry button next to the alert");
  return button;
};

interface Case {
  page: string;
  Page: ComponentType;
  url: string;
  says: string;
  /** What would pass for real data while this request fails. */
  never?: RegExp;
  /** Still on screen: the parts that did load. */
  keeps?: string;
  /** Back once a retry works. */
  shows?: string;
}

const EditMonitor = () => <MonitorForm monitorId="m1" />;
const NewMonitor = () => <MonitorForm />;

const CASES: Case[] = [
  {
    page: "Inicio",
    Page: HomePage,
    url: "/api/monitors",
    says: "No se pudieron cargar los monitores.",
    never: /Todavía no hay monitores|Todo en orden/,
    keeps: "Estado de scrapers",
    shows: "Todo en orden",
  },
  {
    page: "Inicio",
    Page: HomePage,
    url: "/api/scrapers",
    says: "No se pudo cargar el estado de los scrapers.",
    keeps: "Todo en orden",
    shows: "Estado de scrapers",
  },
  {
    page: "Inicio",
    Page: HomePage,
    url: "/api/categories/spend",
    says: "No se pudieron cargar los gastos.",
    never: /Todavía no hay gastos/,
    keeps: "Todo en orden",
    shows: "Todavía no hay gastos este mes.",
  },
  {
    page: "Historial",
    Page: HistoryPage,
    url: "/api/wealth",
    says: "No se pudo cargar el historial de patrimonio.",
    never: /\$|\d registros|No hay registros/,
    keeps: "Cómo se calcula",
    shows: "$2.500.000",
  },
  {
    page: "Presupuesto",
    Page: BudgetPage,
    url: "/api/fixed-expenses",
    says: "No se pudieron cargar los items del presupuesto.",
    never: /\$\d|\d %|\d%|0 items|Todavía no hay items|Sin items/,
    keeps: "Agregar item",
    shows: "Arriendo",
  },
  {
    page: "Presupuesto",
    Page: BudgetPage,
    url: "/api/budget-settings",
    says: "",
    never: /[Ss]in ingreso|Ingresa tu ingreso|NaN/,
    keeps: "$1.000.000",
  },
  {
    page: "Transferencias",
    Page: TransfersPage,
    url: "/api/transfers",
    says: "No se pudieron cargar los movimientos.",
    never: /\$\d|No hay movimientos/,
    keeps: "Registrar movimiento",
    shows: "$999.999",
  },
  {
    page: "Transferencias",
    Page: TransfersPage,
    url: "/api/transfers/suggestions",
    says: "No se pudieron cargar las sugerencias.",
    keeps: "$999.999",
  },
  {
    page: "Transferencias",
    Page: TransfersPage,
    url: "/api/institutions",
    says: "No se pudieron cargar los productos.",
    keeps: "$999.999",
  },
  {
    page: "Gastos",
    Page: ExpensesPage,
    url: "/api/transactions",
    says: "No se pudieron cargar las transacciones.",
    never: /\$0|0 transacciones|No hay transacciones/,
    keeps: "Agregar movimiento",
    shows: "Supermercado",
  },
  {
    page: "Gastos",
    Page: ExpensesPage,
    url: "/api/categories",
    says: "No se pudieron cargar las categorías.",
    never: /Sin categoría/,
    keeps: "Supermercado",
    shows: "Comida",
  },
  {
    page: "Gastos",
    Page: ExpensesPage,
    url: "/api/categories/spend",
    says: "No se pudieron cargar los gastos.",
    keeps: "Supermercado",
  },
  {
    page: "Gastos",
    Page: ExpensesPage,
    url: "/api/institutions",
    says: "No se pudieron cargar los productos.",
    keeps: "Supermercado",
  },
  {
    page: "Monitores",
    Page: MonitorsPage,
    url: "/api/monitors",
    says: "No se pudieron cargar los monitores.",
    never: /Todavía no hay monitores/,
    shows: "Monitor de ejemplo",
  },
  {
    page: "Detalle de monitor",
    Page: MonitorDetailPage,
    url: "/api/monitors/m1",
    says: "No se pudo cargar el monitor.",
    never: /no encontrado/,
    shows: "Monitor de ejemplo",
  },
  {
    page: "Editar monitor",
    Page: EditMonitor,
    url: "/api/monitors/m1",
    says: "No se pudo cargar el monitor.",
    shows: "Guardar cambios",
  },
  {
    page: "Nuevo monitor",
    Page: NewMonitor,
    url: "/api/institutions",
    says: "No se pudieron cargar los productos.",
    never: /No hay productos disponibles/,
    keeps: "Crear monitor",
    shows: "No hay productos disponibles",
  },
  {
    page: "Instituciones",
    Page: InstitutionsPage,
    url: "/api/institutions",
    says: "No se pudieron cargar las instituciones.",
    never: /\$0/,
    shows: "Banco de ejemplo",
  },
  {
    page: "Institución",
    Page: InstitutionPage,
    url: "/api/institutions/banco",
    says: "No se pudo cargar la institución.",
    never: /no encontrada/,
    shows: "Banco de ejemplo",
  },
  {
    page: "Producto",
    Page: ProductPage,
    url: "/api/institutions/banco/products/cuenta",
    says: "No se pudo cargar el producto.",
    never: /no encontrado/,
  },
  {
    page: "Categorías",
    Page: CategoriesPage,
    url: "/api/categories",
    says: "No se pudieron cargar las categorías.",
    never: /0 categorías/,
    shows: "Comida",
  },
  {
    page: "Categorías",
    Page: CategoriesPage,
    url: "/api/categories/suggestions",
    says: "No se pudieron cargar las sugerencias.",
    never: /No hay sugerencias/,
    keeps: "1 categoría",
    shows: "No hay sugerencias por ahora.",
  },
  {
    page: "Categorías",
    Page: CategoriesPage,
    url: "/api/categories/spend",
    says: "No se pudieron cargar los gastos por categoría.",
    never: /\$0/,
    keeps: "Comida",
  },
  {
    page: "Gastos por categoría",
    Page: MonthlyCategoriesPage,
    url: "/api/categories/spend",
    says: "No se pudieron cargar los gastos por categoría.",
    never: /Sin gastos/,
    shows: "Sin gastos en los últimos 12 meses.",
  },
  {
    page: "Gastos por rubro",
    Page: MonthlyRubrosPage,
    url: "/api/categories/spend",
    says: "No se pudieron cargar los gastos por rubro.",
    never: /Sin gastos/,
    shows: "Sin gastos en los últimos 12 meses.",
  },
  {
    page: "Automatizaciones",
    Page: AutomationsPage,
    url: "/api/automations",
    says: "No se pudieron cargar las automatizaciones.",
  },
  ...["/api/categories", "/api/automations/options", "/api/merchant-categories"].map(
    (url) => ({
      page: "Automatizaciones",
      Page: AutomationsPage,
      url,
      says: "No se pudieron cargar todos los nombres y opciones",
    })
  ),
  {
    page: "Credenciales",
    Page: CredentialsPage,
    url: "/api/credentials",
    says: "No se pudo cargar el estado de las credenciales.",
  },
];

describe.each(CASES)(
  "$page without $url",
  ({ Page, url, says, never, keeps, shows }) => {
    it.each(Object.keys(FAILURES))("says so after %s", async (failure) => {
      broken[`GET ${url}`] = FAILURES[failure];
      render(<Page />);

      if (says) {
        const alert = await alertWith(says);
        expect(retryOf(alert).textContent).toBe("Reintentar");
      } else {
        await screen.findByText("Reintentar");
      }
      if (keeps) await waitFor(() => expect(pageText()).toContain(keeps));
      if (never) expect(pageText()).not.toMatch(never);
    });

    it("shows nothing as data while it loads", async () => {
      broken[`GET ${url}`] = () => new Promise(() => {});
      render(<Page />);

      if (keeps) await waitFor(() => expect(pageText()).toContain(keeps));
      if (never) expect(pageText()).not.toMatch(never);
    });

    if (!says || !shows) return;
    it("shows the data once a retry works", async () => {
      broken[`GET ${url}`] = FAILURES["a network failure"];
      render(<Page />);
      const alert = await alertWith(says);

      delete broken[`GET ${url}`];
      fireEvent.click(retryOf(alert));

      await waitFor(() => expect(pageText()).toContain(shows));
      expect(pageText()).not.toContain(says);
    });
  }
);

it("gives up on a request that never answers", async () => {
  vi.useFakeTimers();
  broken["GET /api/wealth"] = () => new Promise(() => {});
  render(<HistoryPage />);
  await act(() => vi.advanceTimersByTimeAsync(API_TIMEOUT_MS - 1));
  expect(screen.queryByRole("alert")).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(1));

  expect(screen.getByRole("alert").textContent).toContain(
    "No se pudo cargar el historial de patrimonio."
  );
});

it("keeps the button focused and announces a retry that fails again", async () => {
  broken["GET /api/wealth"] = FAILURES["HTTP 500 with JSON"];
  render(<HistoryPage />);
  const alert = await alertWith("No se pudo cargar el historial");
  const retry = retryOf(alert);
  retry.focus();

  let answer = () => {};
  broken["GET /api/wealth"] = () =>
    new Promise((resolve) => {
      answer = () => void FAILURES["HTTP 500 with JSON"]().then(resolve);
    });
  fireEvent.click(retry);
  await waitFor(() => expect(alert.textContent).toBe("Reintentando…"));
  const asked = calls.length;
  fireEvent.click(retry);
  expect(calls).toHaveLength(asked);
  answer();

  await waitFor(() => expect(alert.textContent).toContain("No se pudo cargar el historial"));
  expect(document.activeElement).toBe(retry);
});

it("offers to sign in again, in another tab, once the session expired", async () => {
  broken["GET /api/transfers"] = FAILURES["HTTP 401"];
  render(<TransfersPage />);

  const alert = await alertWith("Tu sesión expiró");

  const link = alert.querySelector("a");
  expect(link?.getAttribute("href")).toBe("/login");
  expect(link?.target).toBe("_blank");
});

describe("a write that fails", () => {
  const FAILED_WRITES = [
    "HTTP 500 with JSON",
    "HTTP 500 with HTML",
    "HTTP 401",
    "a network failure",
  ];

  it.each(FAILED_WRITES)("keeps a budget item being added after %s", async (failure) => {
    broken["POST /api/fixed-expenses"] = FAILURES[failure];
    render(<BudgetPage />);
    await screen.findByText("Arriendo", { selector: "td *" });
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Gimnasio" } });
    fireEvent.change(screen.getByLabelText("Monto (CLP)"), { target: { value: "1235" } });

    fireEvent.click(screen.getByText("Agregar"));

    await alertWith("No se pudo agregar el item");
    expect((screen.getByLabelText("Nombre") as HTMLInputElement).value).toBe("Gimnasio");
    expect(document.querySelector("tbody")?.textContent).not.toContain("Gimnasio");
  });

  it.each(FAILED_WRITES)("keeps a manual transaction being added after %s", async (failure) => {
    broken["POST /api/transactions"] = FAILURES[failure];
    render(<ExpensesPage />);
    await screen.findByText("Supermercado");
    const description = screen.getByPlaceholderText("Ej: Supermercado") as HTMLInputElement;
    fireEvent.change(description, { target: { value: "Almuerzo" } });
    fireEvent.change(document.querySelector('input[placeholder^="15"]')!, {
      target: { value: "1235" },
    });

    fireEvent.click(screen.getByText("Agregar"));

    await alertWith("No se pudo agregar el movimiento");
    expect(description.value).toBe("Almuerzo");
  });

  it.each(FAILED_WRITES)("says a budget item was not deleted after %s", async (failure) => {
    broken["DELETE /api/fixed-expenses"] = FAILURES[failure];
    render(<BudgetPage />);

    fireEvent.click(await screen.findByLabelText("Eliminar"));

    await alertWith("No se pudo eliminar el item.");
    expect(document.querySelector("tbody")?.textContent).toContain("Arriendo");
  });

  it.each(FAILED_WRITES)("says a transfer was not deleted or resolved after %s", async (failure) => {
    broken["DELETE /api/transfers"] = FAILURES[failure];
    broken["PUT /api/transfers"] = FAILURES[failure];
    render(<TransfersPage />);

    fireEvent.click(await screen.findByTitle("Eliminar"));
    await alertWith("No se pudo eliminar el movimiento.");
    fireEvent.click(screen.getByTitle("Marcar como resuelto"));
    await alertWith("No se pudo marcar el movimiento como resuelto.");

    expect(pageText()).toContain("1 ($999.999)");
  });
});

it("does not pass a saved budget item for the whole list when the list is unknown", async () => {
  broken["GET /api/fixed-expenses"] = FAILURES["HTTP 500 with JSON"];
  broken["POST /api/fixed-expenses"] = json(EXPENSE, 201);
  render(<BudgetPage />);
  await alertWith("No se pudieron cargar los items");
  fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Arriendo" } });
  fireEvent.change(screen.getByLabelText("Monto (CLP)"), { target: { value: "1000000" } });

  fireEvent.click(screen.getByText("Agregar"));

  await waitFor(() =>
    expect((screen.getByLabelText("Nombre") as HTMLInputElement).value).toBe("")
  );
  expect(pageText()).not.toMatch(/1 item|\$1\.000\.000/);
});

it("keeps loaded figures when a later load fails, and says they may be old", async () => {
  render(<HistoryPage />);
  const remove = await screen.findByLabelText("Eliminar registro histórico");

  broken["GET /api/wealth"] = FAILURES["a network failure"];
  fireEvent.click(remove);

  await alertWith("puede estar desactualizado");
  expect(pageText()).toContain("$2.500.000");
});

it("does not count zero while a search follows a load that failed", async () => {
  broken["GET /api/transactions"] = FAILURES["a network failure"];
  const page = render(<ExpensesPage />);
  await alertWith("No se pudieron cargar las transacciones.");

  broken["GET /api/transactions"] = () => new Promise(() => {});
  searchParams.set("q", "arriendo");
  page.rerender(<ExpensesPage />);

  try {
    await waitFor(() => expect(screen.queryAllByRole("alert")).toHaveLength(0));
    expect(pageText()).not.toMatch(/\$0|0 transacciones|No hay transacciones/);
  } finally {
    searchParams.delete("q");
  }
});

it("keeps the rows when the next page fails, and retries only that page", async () => {
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...TRANSACTION,
      id: `x${from + i}`,
      createdAt: "2026-10-01T12:00:00Z",
    }));
  // One row over the page size: the list goes on.
  broken["GET /api/transactions"] = json(rows(0, 51));
  render(<ExpensesPage />);
  const more = await screen.findByRole("button", { name: "Cargar más" });

  broken["GET /api/transactions"] = FAILURES["HTTP 500 with JSON"];
  fireEvent.click(more);
  const alert = await alertWith("No se pudieron cargar más transacciones.");
  expect(pageText()).toContain("50 transacciones");

  broken["GET /api/transactions"] = json(rows(50, 1));
  fireEvent.click(retryOf(alert));
  await waitFor(() => expect(pageText()).toContain("51 transacciones"));
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
});

it("says a monitor shown as a figure could not be updated", async () => {
  HEALTHY["/api/monitors/m1"] = {
    ...MONITOR,
    display: { chart: "stat", show_margin: false },
    adjustments: [
      {
        id: "a1",
        monitorId: "m1",
        transactionId: "x1",
        createdAt: "2026-10-01T12:00:00Z",
        updatedAt: "2026-10-01T12:00:00Z",
        description: "Supermercado",
        rawDescription: "Supermercado",
        // The card opens on the current month.
        transactionDate: formatLocalDate(new Date()),
        amount: -1235,
        productId: "p1",
        productName: "Cuenta de ejemplo",
        productCurrency: "CLP",
        institutionSlug: "banco",
        institutionName: "Banco de ejemplo",
        deleted: false,
        affects: true,
        effect: -1235,
        endDate: null,
      },
    ],
    adjustmentTotals: [],
  };
  try {
    render(<MonitorDetailPage />);
    await screen.findByText("Monitor de ejemplo");

    broken["GET /api/monitors/m1"] = FAILURES["HTTP 500 with JSON"];
    fireEvent.click(await screen.findByLabelText(/^Quitar variaci/));

    await alertWith("No se pudo actualizar el monitor");
  } finally {
    HEALTHY["/api/monitors/m1"] = MONITOR;
  }
});

describe("the transaction panel", () => {
  const Panel = () => <TransactionDetailSheet transactionId="x1" onClose={() => {}} />;

  it.each(Object.keys(FAILURES))("says so after %s", async (failure) => {
    broken["GET /api/transactions/x1"] = FAILURES[failure];
    render(<Panel />);
    const alert = await alertWith("No se pudo cargar la transacción.");

    delete broken["GET /api/transactions/x1"];
    fireEvent.click(retryOf(alert));

    expect((await screen.findAllByText("Supermercado")).length).toBeGreaterThan(0);
  });

  it("keeps what is being typed when a reload fails", async () => {
    render(<Panel />);
    fireEvent.click(await screen.findByText("Editar"));
    const description = screen.getByDisplayValue("Supermercado") as HTMLInputElement;
    fireEvent.change(description, { target: { value: "Almuerzo" } });
    fireEvent.click(screen.getByLabelText("Agregar nota"));
    fireEvent.change(screen.getByLabelText("Nota"), { target: { value: "Nota" } });

    broken["GET /api/transactions/x1"] = FAILURES["HTTP 500 with JSON"];
    fireEvent.click(screen.getAllByText("Guardar").at(-1)!);

    const alert = await alertWith("No se pudo actualizar la transacción");
    delete broken["GET /api/transactions/x1"];
    fireEvent.click(retryOf(alert));
    await waitFor(() => expect(pageText()).not.toContain("No se pudo actualizar"));
    expect(screen.getByDisplayValue("Almuerzo")).toBe(description);
  });

  it("does not edit an outdated row after a save whose reload failed", async () => {
    render(<Panel />);
    fireEvent.click(await screen.findByText("Editar"));
    fireEvent.change(screen.getByDisplayValue("Supermercado"), {
      target: { value: "Almuerzo" },
    });
    let answer = () => {};
    broken["GET /api/transactions/x1"] = () =>
      new Promise((resolve) => {
        answer = () => void FAILURES["HTTP 500 with JSON"]().then(resolve);
      });
    fireEvent.click(screen.getByText("Guardar"));

    const edit = (await screen.findByText("Editar")) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    answer();
    const alert = await alertWith("No se pudo actualizar la transacción");
    expect(edit.disabled).toBe(true);

    delete broken["GET /api/transactions/x1"];
    fireEvent.click(retryOf(alert));
    await waitFor(() => expect(edit.disabled).toBe(false));
  });

  it("names the product it has when the list of products is unknown", async () => {
    broken["GET /api/institutions"] = FAILURES["a network failure"];
    render(<Panel />);
    fireEvent.click(await screen.findByText("Editar"));

    const product = screen.getByDisplayValue("Cuenta de ejemplo") as HTMLSelectElement;

    expect(product.value).toBe("p1");
  });
});

describe("a preview that fails", () => {
  it.each(Object.keys(FAILURES))("does not take the automation editor down after %s", async (failure) => {
    broken["POST /api/automations/preview"] = FAILURES[failure];
    render(<AutomationPreview definition={{} as never} onRaisePriority={() => {}} />);

    const alert = await alertWith("No se pudo calcular la vista previa");
    const asked = calls.length;
    fireEvent.click(retryOf(alert));

    await waitFor(() => expect(calls.length).toBeGreaterThan(asked));
  });

  it.each(Object.keys(FAILURES))("leaves no old figure in the monitor form after %s", async (failure) => {
    broken["POST /api/monitors/preview"] = json({
      monitor: { thresholds: [] },
      evaluation: { ...MONITOR.evaluation, value: 2500000, adjustment: 0 },
    });
    HEALTHY["/api/monitors/m1"] = {
      ...MONITOR,
      thresholds: [
        { severity: "alert", comparator: "<", expression: "1235", displayExpression: "1235" },
      ],
    };
    try {
      render(<EditMonitor />);
      await waitFor(() => expect(pageText()).toContain("$2.500.000"));

      broken["POST /api/monitors/preview"] = FAILURES[failure];
      fireEvent.change(screen.getByDisplayValue("1000000"), { target: { value: "999999" } });

      await alertWith("No se pudo calcular la vista previa.");
      expect(pageText()).not.toContain("$2.500.000");
    } finally {
      HEALTHY["/api/monitors/m1"] = MONITOR;
    }
  });
});

it("still says a monitor was not saved once its preview fails too", async () => {
  HEALTHY["/api/monitors/m1"] = {
    ...MONITOR,
    thresholds: [
      { severity: "alert", comparator: "<", expression: "1235", displayExpression: "1235" },
    ],
  };
  try {
    render(<EditMonitor />);
    const expression = await screen.findByDisplayValue("1000000");
    broken["PUT /api/monitors/m1"] = FAILURES["a network failure"];
    broken["POST /api/monitors/preview"] = FAILURES["a network failure"];
    // Saved before the preview of the same edit is asked for.
    fireEvent.change(expression, { target: { value: "999999" } });
    fireEvent.click(screen.getByText("Guardar cambios"));

    await alertWith("No se pudo calcular la vista previa.");
    await alertWith("No se pudo guardar el monitor");
  } finally {
    HEALTHY["/api/monitors/m1"] = MONITOR;
  }
});

it("cuts a preview short on either its own signal or the timeout", () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const superseded = withTimeout(controller.signal);
  const slow = withTimeout(new AbortController().signal);
  controller.abort();
  expect([superseded.aborted, slow.aborted]).toEqual([true, false]);
  vi.advanceTimersByTime(API_TIMEOUT_MS);
  expect(slow.aborted).toBe(true);
});

it("shows the runs after a sign-in even when each reply outlasts the polling", async () => {
  const [run] = HEALTHY["/api/scrapers"] as object[];
  broken["GET /api/scrapers"] = json([{ ...run, status: "needs_sign_in" }]);
  broken["GET /api/scrapers/login"] = json({
    logins: [{ institution: "banco", method: "browser" }],
  });
  broken["GET /api/scrapers/login/banco"] = json(null);
  broken["POST /api/scrapers/login/banco"] = json({
    institution: "banco",
    method: "browser",
    state: "succeeded",
  });
  vi.useFakeTimers();
  render(<HomePage />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(pageText()).toContain("necesita que inicies sesión");

  broken["GET /api/scrapers"] = () =>
    new Promise((resolve) =>
      setTimeout(() => void json([{ ...run, finished_at: null }])().then(resolve), 5000)
    );
  fireEvent.click(screen.getByText("Iniciar sesión"));
  // In steps, so that each state change takes effect before the next second.
  for (let second = 0; second < 20; second++) {
    await act(() => vi.advanceTimersByTimeAsync(1000));
  }

  expect(pageText()).not.toContain("necesita que inicies sesión");
});

it("falls back to a page that says so and retries when rendering breaks", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const reset = vi.fn();
  render(<DashboardError error={new Error("boom")} reset={reset} />);

  expect(screen.getByRole("alert").textContent).toContain("No se pudo mostrar esta página.");
  expect(pageText()).not.toContain("boom");
  fireEvent.click(screen.getByText("Reintentar"));

  expect(reset).toHaveBeenCalledOnce();
});
