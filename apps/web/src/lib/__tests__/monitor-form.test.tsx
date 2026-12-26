// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonitorForm } from "@/components/monitors/MonitorForm";

// The threshold expressions the monitor form sends for the amounts typed.
// Every value is synthetic.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));

let previews = 0;
let previewOk = false;
const saved: { currency: string; expressions: string[] }[] = [];

beforeEach(() => {
  saved.length = 0;
  previews = 0;
  previewOk = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/monitors" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      saved.push({
        currency: body.currency,
        expressions: body.thresholds.map((t: { expression: string }) => t.expression),
      });
      return Response.json({ id: "00000000-0000-4000-8000-000000000001" });
    }
    if (url === "/api/institutions") {
      const products = ["CLP", "USD"].map((currency) => ({
        slug: `cuenta-${currency.toLowerCase()}`,
        name: `Cuenta ${currency}`,
        kind: "checking",
        currency,
        isActive: true,
      }));
      return Response.json({
        institutions: [{ slug: "banco-de-prueba", name: "Banco de Prueba", products }],
      });
    }
    previews += 1;
    if (previewOk) {
      const evaluation = { status: "ok", value: 1, thresholds: [], adjustment: 0 };
      return Response.json({ monitor: { thresholds: [] }, evaluation });
    }
    return Response.json({ error: "sin vista previa" }, { status: 400 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: /^(Crear|Guardar)/ }));
const amountBox = () => screen.getByPlaceholderText<HTMLInputElement>(/^1\.?000\.?000$/);

async function open() {
  render(<MonitorForm />);
  await screen.findByRole("option", { name: "USD" });
  type(screen.getByPlaceholderText("Deuda tarjetas vs cuenta"), "Monitor de prueba");
  type(screen.getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")!, "1");
}

function pick(option: string, value: string) {
  type(screen.getByRole("option", { name: option }).closest("select")!, value);
}

describe("MonitorForm amounts", () => {
  it.each(["45.000", "45000", "$ 45.000"])("compiles a fixed %j as 45000 pesos", async (text) => {
    await open();
    type(amountBox(), text);
    save();

    await waitFor(() => expect(saved).toEqual([{ currency: "CLP", expressions: ["45000"] }]));
  });

  it("compiles both ramp amounts as pesos", async () => {
    await open();
    pick("Rampa mensual", "ramp");
    type(amountBox(), "1.500.000");
    type(screen.getByPlaceholderText("30.000"), "45.000");
    save();

    await waitFor(() =>
      expect(saved[0]?.expressions).toEqual(["1500000 - 45000 * (DAY_OF_MONTH() - 1)"])
    );
  });

  it("refuses an ambiguous amount, while typing and on save", async () => {
    await open();
    type(amountBox(), "45.00");
    expect(await screen.findAllByText(/sin decimales/)).not.toHaveLength(0);
    save();

    expect(screen.getAllByText(/sin decimales/)).not.toHaveLength(0);
    expect(saved).toEqual([]);
  });

  it("keeps the decimals of a percentage", async () => {
    await open();
    pick("Porcentaje de un producto", "percent");
    type(screen.getByPlaceholderText("institucion:producto:campo"), "a:b:c");
    type(screen.getByPlaceholderText("70"), "70.5");
    save();

    await waitFor(() => expect(saved[0]?.expressions).toEqual(["a:b:c * 0.705"]));
  });

  it("keeps the decimals of an amount in another currency", async () => {
    await open();
    pick("USD", "USD");
    type(amountBox(), "1234.56");
    save();

    await waitFor(() => expect(saved).toEqual([{ currency: "USD", expressions: ["1234.56"] }]));
  });

  it("keeps the figure when the currency changes", async () => {
    await open();
    type(amountBox(), "45.000");
    pick("USD", "USD");
    expect(amountBox().value).toBe("45000");
    pick("USD", "CLP");
    expect(amountBox().value).toBe("45.000");

    pick("USD", "USD");
    type(amountBox(), "1.500");
    pick("USD", "CLP");
    expect(amountBox().value).toBe("1.5");
    save();
    expect(screen.getAllByText(/sin decimales/)).not.toHaveLength(0);
  });

  it.each(["1.234", "12.125"])(
    "refuses %j dollars as pesos instead of reading thousands",
    async (text) => {
      await open();
      pick("USD", "USD");
      type(amountBox(), text);
      pick("USD", "CLP");
      save();

      expect(screen.getAllByText(/sin decimales/)).not.toHaveLength(0);
      expect(saved).toEqual([]);

      pick("USD", "USD");
      save();
      await waitFor(() => expect(saved).toHaveLength(1));
      expect(Number(saved[0].expressions[0])).toBe(Number(text));
    }
  );

  it("keeps a save error when the preview answers after it", async () => {
    previewOk = true;
    await open();
    type(screen.getByPlaceholderText("Deuda tarjetas vs cuenta"), "");
    type(amountBox(), "45000");
    fireEvent.blur(amountBox());
    save();
    // The preview's own panel, so its answer has been applied.
    await screen.findByText("$1");

    expect(screen.getAllByText("El nombre es obligatorio")).not.toHaveLength(0);
  });

  it("does not take leaving an amount box as an edit", async () => {
    await open();
    type(amountBox(), "45.000");
    await waitFor(() => expect(previews).toBe(1));
    fireEvent.blur(amountBox());
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(previews).toBe(1);
  });
});
