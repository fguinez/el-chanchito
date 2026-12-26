// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ExpenseRubrosPage from "@/app/(dashboard)/expenses/rubros/page";
import { CategoryDetailSheet } from "@/components/categories/CategoryDetailSheet";
import type { ApiCategory } from "@/components/categories/shared";
import { ExpensesTabs } from "@/components/expenses/ExpensesTabs";
import { monthOf } from "@/lib/category-trends";

// Gastos > Rubros and the panels of a rubro and a category, against a stubbed
// API and router. Every name and amount is synthetic.

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const MONTH = monthOf(new Date());

vi.mock("@/components/transactions/transaction-detail-sheet", () => ({
  TransactionDetailSheet: ({ onChanged }: { onChanged: () => void }) => (
    <button onClick={onChanged}>Editar</button>
  ),
}));

const nav = vi.hoisted(() => ({ query: "", replace: vi.fn() }));
vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), replace: nav.replace };
  return {
    useRouter: () => router,
    usePathname: () => "/expenses/rubros",
    useSearchParams: () => new URLSearchParams(nav.query),
  };
});

const CATALOG = {
  groups: [
    { slug: "supermercados", name: "Supermercados", color: "#16a34a", icon: null, sortOrder: 1 },
    { slug: "restaurantes", name: "Restaurantes y delivery", color: "#f97316", icon: null, sortOrder: 2 },
  ],
  codes: [
    { code: "5411", label: "Almacenes", groupSlug: "supermercados" },
    { code: "5812", label: "Restaurantes", groupSlug: "restaurantes" },
    { code: "5814", label: "Comida rápida", groupSlug: "restaurantes" },
  ],
};

let catalogFails = false;
let categoryHasRubros = true;
let requests: URL[] = [];
/** Set: requests by code wait for it. */
let codesHeld: Promise<void> | null = null;
/** What an edit takes out of the first code. */
let moved = 0;

function entry(key: string | null, name: string, net: number, income = Math.max(-net, 0)) {
  const flows = { expenses: net + income, income, net };
  return { key, name, color: "#16a34a", amount: net, percent: 50, ...flows };
}
type Entry = ReturnType<typeof entry>;
const sumOf = (entries: Entry[], field: "expenses" | "income" | "net") =>
  entries.reduce((sum, e) => sum + e[field], 0);

/** Restaurantes y delivery nets 7000: 9000 in one code, a refund of 2000 in
 *  the other. */
function entriesFor(params: URLSearchParams): Entry[] {
  const codes = [entry("5812", "Restaurantes", 9000 - moved), entry("5814", "Comida rápida", -2000)];
  if (params.get("rubro") === "none") return [entry(null, "Sin categoría", 3000)];
  if (params.get("rubro")) {
    return params.get("split") === "1" ? codes : [entry(CATEGORY, "Hogar", 7000, 2000)];
  }
  const rubros = [entry("restaurantes", "Restaurantes y delivery", 7000 - moved)];
  if (params.get("categoryId")) return categoryHasRubros ? rubros : [entry(null, "Sin rubro", 7000)];
  return [...(params.get("split") === "1" ? codes : rubros), entry(null, "Sin rubro", 3000)];
}

function answer({ pathname, searchParams }: URL): unknown {
  if (pathname === "/api/merchant-categories") return CATALOG;
  if (pathname !== "/api/categories/spend") return [];
  const entries = entriesFor(searchParams);
  const flows = {
    total: sumOf(entries.filter((e) => e.net > 0), "net"),
    expenses: sumOf(entries, "expenses"),
    income: sumOf(entries, "income"),
    net: sumOf(entries, "net"),
  };
  const groups =
    searchParams.get("groupBy") === "month"
      ? [{ key: MONTH, label: MONTH, ...flows, categories: entries.filter((e) => e.net > 0) }]
      : searchParams.get("groupBy") === "category"
        ? entries.map((e) => ({ ...e, key: e.key ?? "none", label: e.name, total: e.net, categories: [] }))
        : [];
  return { currency: "CLP", categories: entries, groups, unconvertedCount: 0, unconvertedIncomeCount: 0, ...flows };
}

const section = (title: string) => within(screen.getByText(title).closest("section")!);
const rowOf = (name: string) => screen.getByRole("link", { name }).closest("tr")!;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= (() => ({ matches: true })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  nav.query = "";
  nav.replace.mockClear();
  catalogFails = false;
  categoryHasRubros = true;
  requests = [];
  codesHeld = null;
  moved = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    const url = new URL(path, "https://dashboard.example");
    requests.push(url);
    if (catalogFails && url.pathname === "/api/merchant-categories") {
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
    if (url.searchParams.get("split") === "1") await codesHeld;
    return Response.json(answer(url));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Gastos > Rubros", () => {
  it("is a tab of Gastos, the current one here", () => {
    render(<ExpensesTabs />);
    const tab = screen.getByRole("link", { current: "page" });
    expect([tab.textContent, tab.getAttribute("href")]).toEqual(["Rubros", "/expenses/rubros"]);
  });

  it("lists rubro groups, Sin rubro last, with the coverage of the months shown", async () => {
    render(<ExpenseRubrosPage />);
    const group = await screen.findByRole("link", { name: "Restaurantes y delivery" });
    expect(group.getAttribute("href")).toBe("/expenses/rubros?rubro=restaurantes");
    const none = screen.getByRole("link", { name: "Sin rubro" });
    expect(none.getAttribute("href")).toBe("/expenses/rubros?rubro=none");
    expect(group.compareDocumentPosition(none)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(within(rowOf("Restaurantes y delivery")).getAllByRole("link")[1].getAttribute("href")).toMatch(
      new RegExp(`^/expenses\\?rubro=restaurantes&from=${MONTH}-01&to=.*by=rubro`)
    );
    expect(screen.getByText("Rubro disponible en 70,0% del gasto bruto.")).toBeTruthy();
  });

  it("expands a group to codes that add up to it", async () => {
    render(<ExpenseRubrosPage />);
    const toggle = await screen.findByRole("button", { name: "Códigos de Restaurantes y delivery" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(requests.some((r) => r.searchParams.get("split") === "1")).toBe(false);
    fireEvent.click(toggle);

    const code = await screen.findByRole("link", { name: "Restaurantes" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(code.getAttribute("href")).toBe("/expenses/rubros?rubro=5812");
    expect(rowOf("Restaurantes").textContent).toContain("$9.000");
    const refunds = screen.getByText("Devoluciones e ingresos").closest("tr")!;
    expect(refunds.textContent).toContain("-$2.000");

    fireEvent.click(toggle);
    expect(screen.queryByRole("link", { name: "Restaurantes" })).toBeNull();
  });

  it("reloads after an edit without passing the change off as a refund", async () => {
    render(<ExpenseRubrosPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Códigos de Restaurantes y delivery" })
    );
    await screen.findByText("Devoluciones e ingresos");

    let release = () => {};
    codesHeld = new Promise((resolve) => (release = resolve));
    moved = 4000;
    fireEvent.click(screen.getByText("Editar"));
    await waitFor(() =>
      expect(rowOf("Restaurantes y delivery").textContent).toContain("$3.000")
    );
    expect(screen.queryByText("Devoluciones e ingresos")).toBeNull();

    release();
    const refunds = (await screen.findByText("Devoluciones e ingresos")).closest("tr")!;
    expect(refunds.textContent).toContain("-$2.000");
  });

  it("says why groups do not expand when the catalog fails", async () => {
    catalogFails = true;
    render(<ExpenseRubrosPage />);
    expect(await screen.findByText(/^No se pudieron cargar los códigos/)).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Sin rubro" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Códigos de/ })).toBeNull();
  });
});

describe("the rubro panel", () => {
  it("splits a group by code and by category, refunds included", async () => {
    nav.query = "rubro=restaurantes&period=3m";
    render(<ExpenseRubrosPage />);

    const panel = await screen.findByRole("dialog", { name: /Restaurantes y delivery/ });
    expect(await within(panel).findByText("+$2.000")).toBeTruthy();
    const href = (title: string, name: string) =>
      section(title).getByRole("link", { name }).getAttribute("href");
    expect(href("Por código", "Comida rápida")).toBe("/expenses/rubros?rubro=5814&period=3m");
    expect(href("Categorías en este rubro", "Hogar")).toMatch(
      new RegExp(`^/expenses\\?category=${CATEGORY}&from=.*&to=${MONTH}-..&rubro=restaurantes$`)
    );
    const list = requests.find((r) => r.pathname === "/api/transactions")!;
    expect(list.searchParams.get("rubro")).toBe("restaurantes");
    expect(list.searchParams.has("categoryId")).toBe(false);
  });

  it("shows a code under its group, without a split", async () => {
    nav.query = "rubro=5812";
    render(<ExpenseRubrosPage />);

    const panel = await screen.findByRole("dialog", { name: /Restaurantes \(MCC 5812\)/ });
    const group = within(panel).getByRole("link", { name: "Restaurantes y delivery" });
    expect(group.getAttribute("href")).toMatch(/^\/expenses\/rubros\?rubro=restaurantes&/);
    expect(screen.queryByText("Por código")).toBeNull();
  });

  it("opens Sin rubro and closes back to the tab", async () => {
    nav.query = "rubro=none&period=3m";
    render(<ExpenseRubrosPage />);

    await screen.findByRole("dialog", { name: "Sin rubro" });
    expect(await screen.findByRole("link", { name: "Sin categoría" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(nav.replace).toHaveBeenCalledWith("/expenses/rubros", { scroll: false });
  });

  it.each([
    ["an unknown rubro", "inventado", false, "Rubro no encontrado"],
    ["a catalog that fails", "restaurantes", true, "Rubro"],
  ])("says so for %s", async (_, rubro, fails, title) => {
    catalogFails = fails;
    nav.query = `rubro=${rubro}`;
    render(<ExpenseRubrosPage />);
    expect(await screen.findByRole("dialog", { name: title })).toBeTruthy();
    if (fails) expect(await screen.findByText("No se pudieron cargar los rubros.")).toBeTruthy();
  });
});

describe("the category panel", () => {
  const categories = [
    { id: CATEGORY, name: "Hogar", color: "#336699", icon: null, parentId: null },
  ] as ApiCategory[];

  it("shows the rubros in the category", async () => {
    nav.query = `category=${CATEGORY}&period=3m`;
    render(<CategoryDetailSheet categories={categories} refreshKey={0} />);

    const title = await screen.findByText("Rubros en esta categoría");
    const link = await within(title.closest("section")!).findByRole("link");
    expect(link.getAttribute("href")).toMatch(
      new RegExp(`^/expenses\\?rubro=restaurantes&from=.*&to=${MONTH}-..&category=${CATEGORY}&by=rubro$`)
    );
  });

  it("keeps their section while another period loads", async () => {
    nav.query = `category=${CATEGORY}&period=3m`;
    const sheet = () => <CategoryDetailSheet categories={categories} refreshKey={0} />;
    const { rerender } = render(sheet());
    await screen.findByText("Rubros en esta categoría");

    nav.query = `category=${CATEGORY}&period=12m`;
    rerender(sheet());
    expect(section("Rubros en esta categoría").getByText("Cargando...")).toBeTruthy();
    expect(await section("Rubros en esta categoría").findByRole("link")).toBeTruthy();
  });

  it("leaves them out when none of its rows has one", async () => {
    categoryHasRubros = false;
    nav.query = `category=${CATEGORY}&period=3m`;
    render(<CategoryDetailSheet categories={categories} refreshKey={0} />);

    await waitFor(() =>
      expect(requests.some((r) => r.searchParams.get("dimension") === "rubro")).toBe(true)
    );
    await screen.findByText("Sin transacciones en este período.");
    expect(screen.queryByText("Rubros en esta categoría")).toBeNull();
  });
});
