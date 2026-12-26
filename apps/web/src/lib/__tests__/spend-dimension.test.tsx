// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ExpensesPage from "@/app/(dashboard)/expenses/page";
import { CategoryTrendsCard } from "@/components/dashboard/CategoryTrendsCard";
import { RubroCoverageNote } from "@/components/charts/spend-dimension";
import { CategorySpendCard } from "@/components/institutions/category-spend-card";
import type { CategorySpendResponse } from "@/lib/category-spend";
import { parseExpensesFilters } from "@/lib/expenses-filters";

// The rubro filter on Gastos and the "Ver por" toggle on the three spend
// charts, against a stubbed API and router. Every name and amount is
// synthetic.

const CATEGORY = "11111111-1111-4111-8111-111111111111";

const nav = vi.hoisted(() => ({
  query: "",
  /** Set: navigations stay loading and only land here. */
  pending: null as string | null,
  listeners: new Set<() => void>(),
  push: vi.fn(),
}));
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  const router = {
    push: nav.push,
    replace: (href: string) => {
      const query = href.split("?")[1] ?? "";
      if (nav.pending !== null) {
        nav.pending = query;
        return;
      }
      nav.query = query;
      nav.listeners.forEach((listener) => listener());
    },
  };
  return {
    useRouter: () => router,
    usePathname: () => "/expenses",
    useSearchParams: () => {
      const query = useSyncExternalStore(
        (listener) => {
          nav.listeners.add(listener);
          return () => nav.listeners.delete(listener);
        },
        () => nav.query
      );
      return new URLSearchParams(query);
    },
  };
});

const CATALOG = {
  groups: [
    { slug: "supermercados", name: "Supermercados", color: "#16a34a", icon: null, sortOrder: 1 },
    { slug: "restaurantes", name: "Restaurantes y delivery", color: "#f97316", icon: null, sortOrder: 2 },
  ],
  codes: [
    { code: "5411", label: "Supermercados", groupSlug: "supermercados" },
    { code: "5812", label: "Restaurantes", groupSlug: "restaurantes" },
  ],
};

let hasRubro = true;
let requests: string[] = [];

function entry(key: string | null, name: string, amount: number) {
  return { key, name, color: "#16a34a", amount, percent: 50, expenses: amount, income: 0, net: amount };
}

function answer(url: URL): unknown {
  const { pathname, searchParams } = url;
  if (pathname === "/api/merchant-categories") return CATALOG;
  if (pathname === "/api/institutions") return { institutions: [] };
  if (pathname !== "/api/categories/spend") return [];
  const rubro = searchParams.get("dimension") === "rubro";
  return {
    dimension: rubro ? "rubro" : "category",
    currency: "CLP",
    total: 2000,
    hasRubro,
    categories: rubro
      ? [entry("supermercados", "Supermercados", 1000), entry(null, "Sin rubro", 1000)]
      : [entry(CATEGORY, "Hogar", 1000), entry(null, "Sin categoría", 1000)],
    groups: [],
    unconvertedCount: 0,
    unconvertedIncomeCount: 0,
    ...(rubro && { coverage: { expenses: 2000, withRubro: 1000, percent: 50 } }),
  };
}

const last = (path: string) =>
  new URL(requests.findLast((r) => r.startsWith(path))!, "https://dashboard.example").searchParams;
const pressed = (name: string) =>
  screen.getByRole("button", { name }).getAttribute("aria-pressed");

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.animate ??= (() => ({})) as unknown as Element["animate"];
  window.matchMedia ??= (() => ({ matches: true })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  nav.query = "";
  nav.pending = null;
  hasRubro = true;
  requests = [];
  vi.stubGlobal("fetch", async (path: string) => {
    requests.push(path);
    return Response.json(answer(new URL(path, "https://dashboard.example")));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the rubro filter on Gastos", () => {
  it("narrows the list and the category chart from the URL", async () => {
    nav.query = `rubro=supermercados,5812&category=${CATEGORY}`;
    render(<ExpensesPage />);

    await screen.findByText("Rubro: 2 seleccionados");
    expect(last("/api/transactions?").get("rubro")).toBe("supermercados,5812");
    expect(last("/api/transactions?").get("categoryId")).toBe(CATEGORY);
    expect(last("/api/categories/spend?").get("rubro")).toBe("supermercados,5812");
    expect(last("/api/categories/spend?").get("categoryId")).toBeNull();
  });

  it("writes the ticked rubros to the URL and clears them", async () => {
    render(<ExpensesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Filtrar por rubro" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Sin rubro" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Restaurantes y delivery/ }));

    const filters = () => parseExpensesFilters(new URLSearchParams(nav.query));
    await waitFor(() => expect(filters().rubro).toEqual(["none", "restaurantes"]));
    expect(last("/api/transactions?").get("rubro")).toBe("none,restaurantes");

    fireEvent.click(screen.getByLabelText("Quitar filtro Rubro: 2 seleccionados"));
    await waitFor(() => expect(filters().rubro).toBeUndefined());
  });

  it("keeps a rubro when another control changes before the URL does", async () => {
    render(<ExpensesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Filtrar por rubro" }));
    const option = await screen.findByRole("checkbox", { name: "Sin rubro" });
    nav.pending = "";
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "Rubro", hidden: true }));

    const written = new URLSearchParams(nav.pending);
    expect(written.get("rubro")).toBe("none");
    expect(written.get("by")).toBe("rubro");
  });

  it("names a group the catalog lacks, which can be unticked", async () => {
    nav.query = "rubro=foo";
    render(<ExpensesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Filtrar por rubro" }));
    const option = await screen.findByRole("checkbox", { name: "foo" });
    expect(screen.queryByText("Desconocido")).toBeNull();
    fireEvent.click(option);
    await waitFor(() => expect(nav.query).toBe(""));
  });

  it("charts by rubro, where a slice toggles the filter", async () => {
    nav.query = `category=${CATEGORY}`;
    render(<ExpensesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Rubro" }));

    const slice = await screen.findByRole("button", { name: /^Supermercados/ });
    expect(pressed("Rubro")).toBe("true");
    expect(last("/api/categories/spend?").get("dimension")).toBe("rubro");
    expect(last("/api/categories/spend?").get("categoryId")).toBe(CATEGORY);
    expect(screen.getByText("Rubro disponible en 50,0% del gasto bruto.")).toBeTruthy();

    const params = () => new URLSearchParams(nav.query);
    fireEvent.click(slice);
    expect(params().get("rubro")).toBe("supermercados");
    expect(params().get("category")).toBe(CATEGORY);
    // The chart keeps every slice.
    expect(last("/api/categories/spend?").get("rubro")).toBeNull();
    fireEvent.click(slice);
    expect(params().get("rubro")).toBeNull();
  });
});

describe.each([
  {
    name: "Inicio",
    card: <CategoryTrendsCard />,
    rubroHref: /^\/expenses\/rubros\?rubro=supermercados$/,
  },
  {
    name: "the product page",
    card: <CategorySpendCard scope={{ productId: CATEGORY }} />,
    rubroHref: /^\/expenses\?rubro=supermercados&from=.*by=rubro/,
  },
])("the toggle on $name", ({ card, rubroHref }) => {
  it("switches to rubros with their links, and back", async () => {
    render(card);
    fireEvent.click(await screen.findByRole("button", { name: "Rubro" }));
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();

    const link = await screen.findByRole("link", { name: /^Supermercados/ });
    expect(link.getAttribute("href")).toMatch(rubroHref);
    expect(screen.getByText("Gastos por rubro")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Categoría" }));
    expect(await screen.findByRole("link", { name: /^Hogar/ })).toBeTruthy();
    expect(pressed("Categoría")).toBe("true");
  });

  it("hides without rubros to show", async () => {
    hasRubro = false;
    render(card);

    await screen.findByRole("link", { name: /^Hogar/ });
    expect(screen.queryByRole("group", { name: "Ver por" })).toBeNull();
  });
});

it("never rounds a partial coverage up to 100%", () => {
  const coverage = { expenses: 100_000, withRubro: 99_996, percent: 99.996 };
  render(<RubroCoverageNote data={{ coverage } as CategorySpendResponse} />);
  expect(screen.getByText("Rubro disponible en 99,99% del gasto bruto.")).toBeTruthy();
});
