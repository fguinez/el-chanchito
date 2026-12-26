// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpcomingPaymentsCard } from "@/components/dashboard/UpcomingPaymentsCard";
import HomePage from "@/app/(dashboard)/page";
import type { UpcomingPayment } from "@/lib/upcoming-payments";

// Synthetic cards only: fake names, last-4 1234 and amounts.
function payment(overrides: Partial<UpcomingPayment> = {}): UpcomingPayment {
  return {
    productId: "p-1",
    institutionSlug: "banco-de-prueba",
    institutionName: "Banco de Prueba",
    productSlug: "tarjeta",
    name: "Tarjeta de prueba",
    last4: "1234",
    currency: "CLP",
    status: "pending",
    dueDate: { date: "2026-11-05", estimated: false },
    daysUntilDue: 4,
    amount: 1000000,
    estimated: false,
    minimumPayment: 100000,
    transferredToLocalCurrency: null,
    unknown: null,
    ...overrides,
  };
}

function respond(payments: UpcomingPayment[], ok = true) {
  const fetchMock = vi.fn(async () => ({
    ok,
    json: async () => ({ asOf: "2026-11-01", payments }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The rows' text, with every kind of space as a plain one. */
async function rows(): Promise<string[]> {
  const items = await screen.findAllByRole("listitem");
  return items.map((li) => (li.textContent ?? "").replace(/\s+/g, " "));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UpcomingPaymentsCard", () => {
  it("takes no space with nothing to show", async () => {
    const fetchMock = respond([]);
    const { container } = render(<UpcomingPaymentsCard />);
    expect(container.childElementCount).toBe(0);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve));
    expect(container.childElementCount).toBe(0);
  });

  it("is on Inicio", async () => {
    vi.stubGlobal("fetch", async (url: string) => ({
      ok: url === "/api/upcoming-payments",
      json: async () =>
        url === "/api/upcoming-payments" ? { payments: [payment()] } : [],
    }));
    render(<HomePage />);
    expect(
      await screen.findByRole("region", { name: "Próximos pagos" })
    ).toBeTruthy();
  });

  it("says so when the list cannot be loaded", async () => {
    respond([], false);
    render(<UpcomingPaymentsCard />);
    expect(
      await screen.findByText("No se pudieron cargar los próximos pagos.")
    ).toBeTruthy();
  });

  it("is a named region whose rows open the card's own page", async () => {
    respond([payment()]);
    render(<UpcomingPaymentsCard />);
    const region = await screen.findByRole("region", { name: "Próximos pagos" });
    const links = within(region).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/institutions/banco-de-prueba/tarjeta",
    ]);
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("shows each state in words and each amount in its own currency", async () => {
    respond([
      payment({ status: "overdue", daysUntilDue: -2 }),
      payment({
        productId: "p-2",
        currency: "USD",
        amount: 1234.56,
        estimated: true,
        status: "minimum_paid",
        minimumPayment: null,
        transferredToLocalCurrency: 1234.56,
        dueDate: { date: "2026-11-05", estimated: true },
      }),
      payment({ productId: "p-3", status: "paid", amount: null, minimumPayment: null }),
    ]);
    render(<UpcomingPaymentsCard />);
    const [overdue, dollars, paid] = await rows();
    expect(overdue).toContain("Venció hace 2 días · 05-11-2026");
    expect(overdue).toMatch(/\$\s?1\.000\.000 por pagar Vencido/);
    expect(overdue).toMatch(/Pago mínimo: \$\s?100\.000/);
    expect(dollars).toContain("1,234.56 USD por pagar Mínimo pagado");
    expect(dollars).toContain("05-11-2026 (estimada)");
    expect(dollars).toContain("Estimado con los pagos leídos");
    expect(dollars).toContain("Traspasado a pesos: 1,234.56 USD");
    expect(paid).toContain("Pagada");
    expect(paid).not.toContain("$");
  });

  it("says why an amount is not known, never $0", async () => {
    const unknown = { status: "unknown", amount: null, minimumPayment: null } as const;
    respond([
      payment({ ...unknown, unknown: { reason: "stale", readOn: "2026-10-20" } }),
      payment({
        ...unknown,
        productId: "p-2",
        unknown: { reason: "statement_missing", closedOn: "2026-11-15" },
      }),
      payment({ ...unknown, productId: "p-3", unknown: { reason: "not_reported" } }),
    ]);
    render(<UpcomingPaymentsCard />);
    const texts = await rows();
    expect(texts[0]).toContain("La última lectura es del 20-10-2026.");
    expect(texts[1]).toContain("Falta leer el estado de cuenta del 15-11-2026.");
    expect(texts[2]).toContain("La última lectura no trae el monto facturado.");
    for (const text of texts) {
      expect(text).toContain("Monto sin dato");
      expect(text).not.toContain("$");
    }
  });
});
