// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WealthChangesCard } from "@/components/wealth/wealth-changes-card";
import type { WealthChangeRow, WealthChanges } from "@/lib/wealth-changes";

// The period control and what the card says about each group. Invented data.

const POINTS = [
  { snapshotDate: "2026-01-05", patrimonio: 1000, deuda: 0 },
  { snapshotDate: "2026-05-01", patrimonio: 2000, deuda: 0 },
  { snapshotDate: "2026-06-01", patrimonio: 5000, deuda: 500 },
];

const row = (
  productId: string,
  change: number,
  extra: Partial<WealthChangeRow> = {}
): WealthChangeRow => ({
  productId,
  name: `Producto ${productId}`,
  slug: productId,
  institutionName: "Banco Demo",
  institutionSlug: "demo",
  kind: "checking",
  currency: "CLP",
  role: "asset",
  status: change === 0 ? "unchanged" : "changed",
  change,
  from: 1000,
  to: 1000 + change,
  startedOn: null,
  split: null,
  inactive: false,
  lastCheckedOn: null,
  convertible: true,
  ...extra,
});

const CHANGES: WealthChanges = {
  from: { date: "2026-05-01", patrimonio: 2000, deuda: 0, ahorro: 2000 },
  to: { date: "2026-06-01", patrimonio: 5000, deuda: 500, ahorro: 4500 },
  change: 2500,
  supportedFrom: "2026-01-05",
  rows: [
    row("nuevo", 2500, { status: "started", from: null, to: 2500, startedOn: "2026-05-20" }),
    row("cuenta", 700),
    row("tarjeta", -700, { role: "liability", from: 0, to: 700 }),
    row("quieto", 0),
  ],
};

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
const asked = () =>
  fetchMock.mock.calls.map(([url]) => url.split("?")[1]);

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json(CHANGES));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (points = POINTS, onOutdated = vi.fn()) => {
  render(<WealthChangesCard points={points} onOutdated={onOutdated} />);
  return onOutdated;
};

describe("WealthChangesCard", () => {
  it("opens on the shortest period and announces the total", async () => {
    show();

    const status = screen.getByRole("status");
    await within(status).findByText(/tu ahorro neto subió/);
    expect(asked()).toEqual(["from=2026-05-01&to=2026-06-01"]);
    expect(status.textContent).toContain("Entre el 01-05-2026 y el 01-06-2026");
    expect(status.textContent).toContain("$2.500");
    expect(screen.getByRole("button", { name: "1 mes", pressed: true })).toBeTruthy();
  });

  it("keeps a product that started being recorded out of the gains", async () => {
    show();

    const recorded = await screen.findByRole("list", { name: "Cambios de registro" });
    const raised = screen.getByRole("list", { name: "Subieron tu ahorro neto" });
    const lowered = screen.getByRole("list", { name: "Bajaron tu ahorro neto" });
    expect(recorded.textContent).toContain("Empezó a registrarse el 20-05-2026");
    expect(within(raised).getAllByRole("listitem")).toHaveLength(1);
    expect(raised.textContent).toContain("Producto cuenta");
    expect(lowered.textContent).toContain("Producto tarjeta");
    expect(screen.getByText(/No son ganancias ni pérdidas/)).toBeTruthy();
    expect(screen.getByText("1 producto sin cambios")).toBeTruthy();
    expect(screen.getByText(/tipos de cambio y precios de cripto\s+de hoy/)).toBeTruthy();
  });

  it("asks again for another quick period", async () => {
    show();
    await screen.findByRole("list", { name: "Cambios de registro" });

    fireEvent.click(screen.getByRole("button", { name: "Todo" }));

    expect(asked().at(-1)).toBe("from=2026-01-05&to=2026-06-01");
    expect(screen.getByRole("button", { name: "Todo", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 mes", pressed: false })).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    await screen.findByRole("list", { name: "Cambios de registro" });
  });

  it("explains a refused start date next to its field", async () => {
    show();
    await screen.findByRole("list", { name: "Cambios de registro" });
    fetchMock.mockImplementation(async () =>
      Response.json(
        { error: "…", field: "from", reason: "legacy_totals", supportedFrom: "2026-01-05" },
        { status: 400 }
      )
    );

    const from = screen.getByLabelText("Desde");
    fireEvent.change(from, { target: { value: "2025-12-01" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.submit(screen.getByRole("form", { name: "Fechas exactas" }));

    const reason = await screen.findByText(/solo hay totales ingresados a mano/);
    expect(asked().at(-1)).toBe("from=2025-12-01&to=2026-06-01");
    expect(reason.textContent).toContain("desde el 05-01-2026");
    expect(reason.getAttribute("role")).toBe("alert");
    expect(from.getAttribute("aria-invalid")).toBe("true");
    expect(from.getAttribute("aria-describedby")).toBe(reason.id);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it.each([
    ["", "Completa las dos fechas."],
    ["2026-01-01", "“Hasta” debe ser posterior a “Desde”."],
  ])("does not ask when Hasta is %j", async (value, message) => {
    show();
    await screen.findByRole("list", { name: "Cambios de registro" });

    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value } });
    fireEvent.submit(screen.getByRole("form", { name: "Fechas exactas" }));

    expect(screen.getByRole("alert").textContent).toBe(message);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries the same period after a failure", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    show();
    await screen.findByText(/No se pudo cargar/);

    fireEvent.click(screen.getByRole("button", { name: "1 mes" }));

    await screen.findByRole("list", { name: "Cambios de registro" });
    expect(screen.getByRole("alert").textContent).toBe("");
  });

  it("reloads the chart only when it shows other totals for those dates", async () => {
    const same = show();
    await screen.findByRole("list", { name: "Cambios de registro" });
    expect(same).not.toHaveBeenCalled();
    cleanup();

    const older = show(POINTS.with(2, { ...POINTS[2], patrimonio: 4999 }));
    await screen.findByRole("list", { name: "Cambios de registro" });
    expect(older).toHaveBeenCalledTimes(1);
  });

  it("asks for a second day before comparing, and hides without points", () => {
    show(POINTS.slice(0, 1));
    expect(screen.getByText(/al menos dos días/)).toBeTruthy();
    cleanup();

    show([]);
    expect(document.body.textContent).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
