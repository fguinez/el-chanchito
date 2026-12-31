// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveEndChoice,
  shiftMonth,
  toEndDate,
  type EndChoice,
} from "@/components/monitors/AdjustmentEnd";
import { AdjustmentsCard } from "@/components/monitors/AdjustmentsCard";
import type { ApiAdjustment } from "@/components/monitors/shared";

// When a variación ends: the date choices, the edit dialog and how the card
// lists one that crosses months. All data is synthetic.

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const ADJUSTMENT: ApiAdjustment = {
  id: "a1",
  monitorId: "m1",
  transactionId: "x1",
  createdAt: "2026-07-30T12:00:00Z",
  updatedAt: "2026-07-30T12:00:00Z",
  description: "Compra de prueba",
  rawDescription: "COMPRA PRUEBA",
  transactionDate: "2026-12-30",
  endDate: "2027-01-15",
  amount: -999999,
  productId: "p1",
  productName: "Cuenta de prueba",
  productCurrency: "CLP",
  institutionSlug: "banco_demo",
  institutionName: "Banco Demo",
  deleted: false,
  affects: true,
  effect: -999999,
};

function renderCard() {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2027, 0, 5) });
  const onChanged = vi.fn();
  render(
    <AdjustmentsCard
      monitorId="m1"
      currency="CLP"
      adjustments={[ADJUSTMENT]}
      totals={[
        { day: "2026-12-30", total: -999999 },
        { day: "2027-01-16", total: 0 },
      ]}
      refreshing={false}
      onChanged={onChanged}
    />
  );
  return onChanged;
}

function mockFetch() {
  const fetchMock = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(Response.json({ url, method: init?.method }))
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("end choices", () => {
  it.each<[EndChoice, string, string, string | null]>([
    [{ kind: "month" }, "2026-12", "2026-12-31", null],
    [{ kind: "next-month" }, "2026-12", "2027-01-31", "2027-01-31"],
    [{ kind: "next-month" }, "2027-01", "2027-02-28", "2027-02-28"],
    [{ kind: "date", date: "2027-01-15" }, "2026-12", "2027-01-15", "2027-01-15"],
    [{ kind: "date", date: "" }, "2026-12", "", ""],
  ])("%j from %s", (choice, month, day, sent) => {
    expect(resolveEndChoice(choice, month)).toBe(day);
    expect(toEndDate(choice, month)).toBe(sent);
  });

  it("shifts months across a year", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
  });
});

describe("a variación that crosses months", () => {
  it("shows on day 1 of the next month and where it ends", () => {
    renderCard();

    const rows = screen.getAllByRole("row").map((row) => row.textContent);
    expect(rows[1]).toMatch(/^01-01-2027Compra de prueba.*Del 30-12-2026 al 15-01-2027/);
    expect(rows[2]).toMatch(/^16-01-2027Deja de aplicar: Compra de prueba/);
  });

  it("goes back to the end of its month from the dialog", async () => {
    const fetchMock = mockFetch();
    const onChanged = renderCard();

    fireEvent.click(screen.getByLabelText(/^Cambiar término/));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Fin de diciembre" }));
    fireEvent.click(dialog.getByRole("button", { name: "Guardar" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/monitors/m1/adjustments/a1");
    expect(init?.method).toBe("PATCH");
    expect(init?.body).toBe(JSON.stringify({ endDate: null }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("refuses an end before its transaction, until another is picked", async () => {
    const fetchMock = mockFetch();
    renderCard();

    fireEvent.click(screen.getByLabelText(/^Cambiar término/));
    const dialog = within(await screen.findByRole("dialog"));
    const field = dialog.getByLabelText("Ignorar hasta");
    fireEvent.change(field, { target: { value: "2026-12-29" } });
    fireEvent.click(dialog.getByRole("button", { name: "Guardar" }));
    expect(dialog.getByRole("alert").textContent).toMatch(/igual o posterior/);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "2027-01-31" } });
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(
      dialog.getByRole("button", { name: "Fin de enero" }).getAttribute("aria-pressed")
    ).toBe("true");
  });

  it("returns the focus to its button when closed", async () => {
    renderCard();
    const button = screen.getByLabelText(/^Cambiar término/);
    button.focus();
    fireEvent.click(button);
    const dialog = within(await screen.findByRole("dialog"));

    fireEvent.click(dialog.getByRole("button", { name: "Cancelar" }));

    await waitFor(() => expect(document.activeElement).toBe(button));
  });
});
