// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ExpensesPage from "@/app/(dashboard)/expenses/page";
import TransfersPage from "@/app/(dashboard)/transfers/page";
import BudgetPage from "@/app/(dashboard)/budget/page";

// What each page's CLP form sends for the amount typed. Values are synthetic.

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const FROM = "00000000-0000-4000-8000-000000000001";
const TO = "00000000-0000-4000-8000-000000000002";
const product = (id: string, name: string) => ({ id, name, isActive: true, currency: "CLP" });
const GETS: Record<string, unknown> = {
  "/api/institutions": {
    institutions: [
      {
        slug: "banco-de-prueba",
        name: "Banco de Prueba",
        products: [product(FROM, "Cuenta A"), product(TO, "Cuenta B")],
      },
    ],
  },
  "/api/budget-settings": { monthlyIncome: 0 },
  "/api/merchant-categories": { groups: [], codes: [] },
};

const posts: { url: string; amount: unknown }[] = [];

beforeEach(() => {
  posts.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // jsdom has none; the budget chart asks for reduced motion.
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push({ url, amount: body.amount });
      return Response.json({ id: FROM, isShared: false, sharedRatio: null, ...body });
    }
    if (/spend|suggestions/.test(url)) return Response.json({}, { status: 500 });
    return Response.json(GETS[url] ?? []);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const FORMS = [
  {
    name: "Gastos",
    url: "/api/transactions",
    sent: -45_000,
    open: async () => {
      render(<ExpensesPage />);
      fireEvent.change(await screen.findByPlaceholderText("Ej: Supermercado"), {
        target: { value: "COMERCIO SINTETICO" },
      });
    },
  },
  {
    name: "Transferencias",
    url: "/api/transfers",
    sent: 45_000,
    open: async () => {
      render(<TransfersPage />);
      await screen.findAllByRole("option", { name: /Cuenta A/ });
      const [from, to] = screen.getAllByRole("combobox");
      fireEvent.change(from, { target: { value: FROM } });
      fireEvent.change(to, { target: { value: TO } });
      fireEvent.change(screen.getByPlaceholderText(/Prestamo/), {
        target: { value: "Traspaso de prueba" },
      });
    },
  },
  {
    name: "Presupuesto",
    url: "/api/fixed-expenses",
    sent: 45_000,
    open: async () => {
      render(<BudgetPage />);
      fireEvent.change(await screen.findByLabelText("Nombre"), {
        target: { value: "Arriendo" },
      });
    },
  },
];

function submit(amount: string) {
  fireEvent.change(screen.getByLabelText("Monto (CLP)"), { target: { value: amount } });
  fireEvent.click(screen.getByRole("button", { name: "Agregar" }));
}

describe.each(FORMS)("the $name form", ({ open, url, sent }) => {
  it.each(["45.000", "45000", "$ 45.000"])("sends %j as 45000", async (amount) => {
    await open();
    submit(amount);

    await waitFor(() => expect(posts).toEqual([{ url, amount: sent }]));
  });

  it("refuses 45.00 with a message", async () => {
    await open();
    submit("45.00");

    expect(await screen.findByText(/sin decimales/)).toBeTruthy();
    expect(posts).toEqual([]);
  });
});
