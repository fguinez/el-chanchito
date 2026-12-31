// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import BudgetPage from "@/app/(dashboard)/budget/page";
import CategoriesPage from "@/app/(dashboard)/categories/page";
import ExpenseCategoriesPage from "@/app/(dashboard)/expenses/categories/page";
import HistoryPage from "@/app/(dashboard)/history/page";
import InstitutionPage from "@/app/(dashboard)/institutions/[institution]/page";
import InstitutionsPage from "@/app/(dashboard)/institutions/page";
import MonitorPage from "@/app/(dashboard)/monitors/[id]/page";
import TransfersPage from "@/app/(dashboard)/transfers/page";

// The rows that made phones scroll sideways, and the names of the tables that
// scroll inside their card. jsdom applies no CSS, so the wrapping is only
// checked by its classes. Synthetic data only.

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ institution: "demo", id: "11111111-1111-4111-8111-111111111111" }),
}));

const PRODUCT = {
  accountId: "a1",
  accountName: "Personal",
  parentProductId: null,
  currency: "CLP",
  currentBalance: 1000,
  currentBalanceClp: 1000,
  exchangeRate: null,
  balanceAsOf: null,
  externalRef: null,
  attributes: {},
  isActive: true,
  displayOrder: 0,
};

const INSTITUTION = {
  id: "i1",
  slug: "demo",
  name: "Banco Demo",
  kind: "bank",
  country: "CL",
  url: "https://example.com",
  products: [
    {
      ...PRODUCT,
      id: "p1",
      kind: "checking",
      name: "Cuenta Demo",
      defaultName: "Cuenta Demo",
      slug: "cuenta",
      metrics: { kind: "checking", balance: 1000 },
    },
    {
      ...PRODUCT,
      id: "p2",
      kind: "credit_card",
      name: "Tarjeta Demo",
      defaultName: "Tarjeta Demo",
      slug: "tarjeta",
      metrics: { kind: "credit_card", available: 1000, owed: 0 },
    },
  ],
  subtotals: { byCurrency: [], clp: null, patrimonioClp: 0, deudaClp: 0, convertible: true },
};

const transfer = (id: string, status: string) => ({
  id,
  description: `Movimiento ${id}`,
  amount: 1000,
  fromProductId: null,
  toProductId: null,
  fromTransactionId: null,
  toTransactionId: null,
  transferDate: "2026-01-02",
  status,
  autoLinked: false,
  notes: null,
  fromProduct: null,
  toProduct: null,
  fromTransaction: null,
  toTransaction: null,
  fromHasFeed: false,
  toHasFeed: false,
});

const leg = (transactionId: string, amount: number) => ({
  transactionId,
  amount,
  date: "2026-01-02",
  description: "Traspaso demo",
  displayDescription: "Traspaso demo",
  productId: `p-${transactionId}`,
  productName: "Cuenta Demo",
  productSlug: "cuenta",
  institutionSlug: "demo",
  institutionName: "Banco Demo",
});

const RESPONSES: Record<string, unknown> = {
  "/api/transfers": [transfer("t1", "pending"), transfer("t2", "resolved")],
  "/api/transfers/suggestions": {
    suggestions: [
      { id: "s1", kind: "pair", amount: 1000, score: 50, evidence: [], source: leg("x1", -1000), target: leg("x2", 1000) },
    ],
    autoLinked: [],
  },
  "/api/institutions": {
    institutions: [INSTITUTION],
    totals: { patrimonioClp: 0, deudaClp: 0, netClp: 0 },
  },
  "/api/institutions/demo": { institution: INSTITUTION },
  "/api/scrapers/available": { scrapers: [] },
  "/api/categories": [
    {
      id: "c1",
      name: "Categoría Demo",
      parentId: null,
      color: null,
      icon: null,
      automationCount: 0,
      directTransactionCount: 0,
      transactionCount: 0,
    },
  ],
  "/api/categories/spend": {
    currency: "CLP",
    total: 0,
    categories: [],
    groups: [],
    unconvertedCount: 0,
  },
  "/api/categories/suggestions": {
    suggestions: [
      {
        sampleTransactionId: "x3",
        categoryId: "c1",
        description: "Comercio Demo",
        count: 2,
        latestDate: "2026-01-02",
      },
    ],
  },
  "/api/wealth": [
    {
      id: "w1",
      snapshotDate: "2026-01-02",
      patrimonio: 1000,
      deuda: 0,
      fintualBalance: null,
      mercadopagoBalance: null,
      banchileSavings: null,
      notes: null,
      source: "legacy",
      ahorro: 1000,
      periodSavings: null,
      monthsBetween: null,
      monthlyRate: null,
    },
  ],
  "/api/budget-settings": { monthlyIncome: 1000 },
  "/api/fixed-expenses": [
    {
      id: "f1",
      name: "Item Demo",
      amount: 1000,
      kind: "fixed",
      isShared: false,
      sharedRatio: null,
      activeFrom: null,
      activeTo: null,
    },
  ],
  "/api/monitors/11111111-1111-4111-8111-111111111111": {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Monitor Demo",
    description: null,
    currency: "CLP",
    displayExpression: "1",
    thresholds: [],
    display: { chart: "stat", show_margin: false },
    isActive: true,
    evaluation: {
      status: "ok",
      value: 1,
      thresholds: [],
      margin: null,
      adjustment: 0,
      staleAsOf: null,
      noDataReason: null,
    },
    adjustments: [],
    adjustmentTotals: [],
    references: [],
    history: [],
  },
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const body = RESPONSES[String(input).split("?")[0]];
      return body === undefined
        ? Response.json({ error: "Not found" }, { status: 404 })
        : Response.json(body);
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("rows that did not fit on a phone", () => {
  it("wraps the new transfer form", async () => {
    render(<TransfersPage />);

    const row = (await screen.findByRole("button", { name: "Agregar" })).parentElement!;

    expect(row.classList).toContain("max-sm:flex-wrap");
    expect(row.firstElementChild!.classList).toContain("max-sm:min-w-48");
  });

  it.each([
    ["institution", InstitutionPage, /Banco Demo/, "flex-wrap"],
    ["institutions", InstitutionsPage, "Instituciones", "max-[24rem]:flex-wrap"],
    ["monitor", MonitorPage, /Monitor Demo/, "flex-wrap"],
    ["categories", CategoriesPage, "Categorías", "max-[24rem]:flex-wrap"],
  ])("wraps the %s page header", async (_, Page, name, wraps) => {
    render(<Page />);
    // Every one of these headers holds a button, unlike the loading state.
    const header = await vi.waitFor(() => {
      const heading = screen.getByRole("heading", { level: 2, name });
      const row = heading.closest(".justify-between");
      expect(row?.querySelector("button, a")).toBeTruthy();
      return row!;
    });

    expect(header.classList).toContain(wraps);
  });

  it.each([
    ["the monitor's month picker", MonitorPage, () => screen.findByRole("button", { name: "Mes anterior" })],
    ["the period of Gastos > Categorías", ExpenseCategoriesPage, () => screen.findByRole("button", { name: "24 meses" })],
  ])("puts %s under its title", async (_, Page, find) => {
    render(<Page />);

    const action = (await find()).closest('[data-slot="card-action"]')!;
    const header = action.closest('[data-slot="card-header"]')!.classList;

    expect(header).toContain("max-[24rem]:has-data-[slot=card-action]:grid-cols-1");
    expect(header).toContain("max-[24rem]:*:data-[slot=card-action]:row-auto");
  });
});

describe("names of the tables that scroll sideways", () => {
  it.each([
    ["transfers", TransfersPage, ["Movimientos sugeridos", "Movimientos pendientes", "Movimientos resueltos"]],
    ["institutions", InstitutionsPage, ["Cuentas y efectivo de Banco Demo", "Tarjetas y líneas de crédito de Banco Demo"]],
    ["institution", InstitutionPage, ["Cuentas y efectivo de Banco Demo", "Tarjetas y líneas de crédito de Banco Demo"]],
    ["history", HistoryPage, ["Registros históricos"]],
    ["categories", CategoriesPage, ["Categorías", "Sugerencias de categoría"]],
    ["budget", BudgetPage, ["Items del presupuesto"]],
  ])("names every table on the %s page", async (_, Page, names) => {
    render(<Page />);

    for (const name of names) await screen.findByRole("table", { name });

    expect(screen.getAllByRole("table")).toHaveLength(names.length);
  });
});
