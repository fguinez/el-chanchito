// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDetail } from "@/app/api/transactions/[id]/route";
import { TransactionEditForm } from "@/components/transactions/transaction-edit-form";

// What the edit form PATCHes for each amount typed. Every value is synthetic.

const patches: unknown[] = [];

beforeEach(() => {
  patches.length = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
    return Response.json(url === "/api/institutions" ? { institutions: [] } : []);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(currency: string, amount: number) {
  const onSaved = vi.fn();
  const txn = {
    id: "00000000-0000-4000-8000-000000000001",
    productId: "00000000-0000-4000-8000-000000000002",
    categoryId: null,
    description: "COMERCIO SINTETICO",
    customDescription: null,
    amount,
    transactionDate: "2026-01-15",
    scheduledMonth: "2026-01-01",
    externalId: null,
    isInternalTransfer: false,
    product: { currency },
  } as TransactionDetail;
  render(<TransactionEditForm txn={txn} onSaved={onSaved} onCancel={vi.fn()} />);
  const box = screen.getByLabelText<HTMLInputElement>(`Monto (${currency})`);
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
  return { box, save, onSaved };
}

describe("TransactionEditForm amount", () => {
  it.each(["45.000", "45000", "$ 45.000"])("saves %j on a CLP row as 45000", async (text) => {
    const { box, save, onSaved } = open("CLP", -1000);
    fireEvent.change(box, { target: { value: text } });
    save();

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patches).toEqual([{ amount: -45_000 }]);
  });

  it("refuses an ambiguous CLP amount", () => {
    const { box, save } = open("CLP", -1000);
    fireEvent.change(box, { target: { value: "45.00" } });
    save();

    expect(screen.getByText(/sin decimales/)).toBeTruthy();
    expect(patches).toEqual([]);
  });

  it("rewrites a valid CLP amount with thousands separators on blur", () => {
    const { box } = open("CLP", -1000);
    fireEvent.change(box, { target: { value: "45000" } });
    fireEvent.blur(box);

    expect(box.value).toBe("45.000");
    expect(box.inputMode).toBe("numeric");
  });

  it("leaves an untouched amount out, even past int32", async () => {
    const { box, save, onSaved } = open("CLP", -9_999_999_999);
    expect(box.value).toBe("9.999.999.999");
    fireEvent.click(screen.getByLabelText("Transferencia interna"));
    save();

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patches).toEqual([{ isInternalTransfer: true }]);
  });

  it("keeps the cents of a USD row", async () => {
    const { box, save, onSaved } = open("USD", -1234.56);
    expect(box.value).toBe("1234.56");
    fireEvent.change(box, { target: { value: "1234.57" } });
    save();

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(patches).toEqual([{ amount: -1234.57 }]);
  });

  it.each(["1.234", "45.000", "1.000", "1.500"])("refuses %j on a USD row", (text) => {
    const { box, save } = open("USD", -1234.56);
    fireEvent.change(box, { target: { value: text } });
    save();

    expect(screen.getByText(/hasta dos decimales/)).toBeTruthy();
    expect(patches).toEqual([]);
  });
});
