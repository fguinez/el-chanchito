// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RecurringChargesPage from "@/app/(dashboard)/expenses/recurring/page";
import type { RecurringChargeItem } from "@/lib/recurring-charges-db";

// Gastos > Recurrentes against a stubbed API. Every name and amount is synthetic.

vi.mock("@/components/transactions/transaction-detail-sheet", () => ({
  TransactionDetailSheet: () => null,
}));
const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => {
  const router = { replace: nav.replace };
  return {
    useRouter: () => router,
    usePathname: () => "/expenses/recurring",
    useSearchParams: () => new URLSearchParams(),
  };
});

function item(id: string, label: string, extra: Partial<RecurringChargeItem> = {}): RecurringChargeItem {
  return {
    id,
    label,
    suggestedName: label,
    description: label,
    productId: "card",
    productName: "Tarjeta de prueba",
    institutionName: "Banco de Prueba",
    currency: "CLP",
    variable: false,
    day: 5,
    monthly: 10_000,
    yearly: 120_000,
    monthlyClp: 10_000,
    priceChange: null,
    status: "ok",
    expectedDate: "2026-07-05",
    coveredThrough: "2026-06-18",
    occurrences: ["2026-06-05", "2026-05-05", "2026-04-05"].map((date, i) => ({
      id: `${id}-${i}`,
      date,
      amount: 10_000,
    })),
    budget: null,
    ...extra,
  };
}

let charges: RecurringChargeItem[] = [];
let posts: unknown[] = [];
let stale = 0;
let failReload = false;

beforeEach(() => {
  posts = [];
  stale = 0;
  failReload = false;
  nav.replace.mockClear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push([url, body]);
      charges = charges.map((c) => ({ ...c, budget: { id: "i", name: body.name, named: true } }));
      return Response.json({ id: "i", ...body }, { status: 201 });
    }
    if (posts.length > 0 && failReload) return new Response(null, { status: 500 });
    return Response.json({ today: "2026-06-18", charges, stale });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rowOf = async (name: string) =>
  within((await screen.findByRole("heading", { name })).closest("li")!);

describe("Gastos > Recurrentes", () => {
  it("shows the cost, a price rise, a missing charge and the totals without it", async () => {
    charges = [
      item("a", "Nube", { priceChange: { percent: 12.04, since: "2026-06-05" } }),
      item("b", "Gimnasio", { status: "missing", expectedDate: "2026-06-05" }),
      item("c", "Seguro", { status: "missing", expectedDate: "2026-05-28" }),
    ];
    render(<RecurringChargesPage />);

    const nube = await rowOf("Nube");
    expect(nube.getByText("Subió 12%")).toBeTruthy();
    expect(nube.getByText(/120\.000 al año/)).toBeTruthy();
    expect((await rowOf("Gimnasio")).getByText("No llegó este mes")).toBeTruthy();
    expect((await rowOf("Seguro")).getByText("No llegó en mayo")).toBeTruthy();
    expect(screen.getByText("Al mes").nextElementSibling?.textContent).toMatch(/10\.000/);
    expect(screen.getByText(/Sin contar 2 cobros que no llegaron/)).toBeTruthy();
  });

  it("says where the data ends instead of claiming a missing charge", async () => {
    charges = [
      item("a", "Nube", { status: "unknown", expectedDate: "2026-06-05", coveredThrough: "2026-06-01" }),
    ];
    render(<RecurringChargesPage />);

    const nube = await rowOf("Nube");
    expect(nube.getByText(/llegan hasta el 01-06-2026/)).toBeTruthy();
    expect(nube.queryByText(/No llegó/)).toBeNull();
  });

  it("says that days are unread when later ones are not", async () => {
    charges = [
      item("a", "Nube", { status: "unknown", expectedDate: "2026-06-05", coveredThrough: "2026-06-18" }),
    ];
    render(<RecurringChargesPage />);

    expect((await rowOf("Nube")).getByText(/Faltan lecturas de esos días/)).toBeTruthy();
  });

  it("opens the charges it is based on, and one of them", async () => {
    charges = [item("a", "Nube")];
    render(<RecurringChargesPage />);
    const nube = await rowOf("Nube");
    const toggle = nube.getByRole("button", { name: "Ver los 3 cobros de Nube" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(nube.queryByRole("button", { name: /05-05-2026/ })).toBeNull();

    fireEvent.click(toggle);
    fireEvent.click(nube.getByRole("button", { name: /05-05-2026/ }));

    expect(nav.replace.mock.calls[0][0]).toContain("txn=a-1");
  });

  it("saves the pre-filled item only on submit, then links to it with the focus", async () => {
    charges = [item("a", "Nube", { variable: true })];
    render(<RecurringChargesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Agregar a Presupuesto: Nube" }));
    const dialog = within(screen.getByRole("dialog", { name: "Agregar al presupuesto" }));
    expect((dialog.getByLabelText("Nombre") as HTMLInputElement).value).toBe("Nube");
    expect((dialog.getByLabelText("Monto (CLP)") as HTMLInputElement).value).toBe("10.000");
    expect(posts).toEqual([]);

    fireEvent.click(dialog.getByRole("button", { name: "Agregar" }));

    const link = await screen.findByRole("link", { name: "En Presupuesto: Nube" });
    expect(posts).toEqual([
      ["/api/fixed-expenses", expect.objectContaining({ name: "Nube", amount: 10_000, kind: "estimated" })],
    ]);
    await waitFor(() => expect(document.activeElement).toBe(link));
    expect(screen.getByRole("status").textContent).toBe("Nube: agregado a Presupuesto.");
  });

  it("does not offer a saved item again when the reload fails", async () => {
    charges = [item("a", "Nube")];
    failReload = true;
    render(<RecurringChargesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Agregar a Presupuesto: Nube" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar" }));

    const link = await screen.findByRole("link", { name: "En Presupuesto" });
    await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(link));
    expect(screen.queryByRole("button", { name: /Agregar a Presupuesto/ })).toBeNull();
  });

  it("says so when old data hides charges", async () => {
    charges = [];
    stale = 2;
    render(<RecurringChargesPage />);

    expect(await screen.findByText(/No se muestran 2 cobros/)).toBeTruthy();
    expect(screen.queryByText(/Todavía no hay cobros/)).toBeNull();
  });

  it("asks about an item that only shares the amount", async () => {
    charges = [item("a", "Energía", { budget: { id: "i", name: "Luz", named: false } })];
    render(<RecurringChargesPage />);

    const row = await rowOf("Energía");
    expect(row.getByText(/¿Es «Luz»\?/)).toBeTruthy();
    expect(row.getByRole("button", { name: /Agregar a Presupuesto/ })).toBeTruthy();
  });
});
