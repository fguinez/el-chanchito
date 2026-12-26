import { describe, expect, it } from "vitest";
import {
  detectRecurringCharges,
  matchBudgetItems,
  type ChargeRow,
  type Stretch,
} from "@/lib/recurring-charges";

// Every name, day and amount is synthetic.

const TODAY = "2026-06-18";
let nextId = 0;

function charge(
  description: string,
  date: string,
  amount: number,
  extra: Partial<ChargeRow> = {}
): ChargeRow {
  return {
    id: `t${String(++nextId).padStart(4, "0")}`,
    description,
    label: description,
    productId: "card",
    currency: "CLP",
    amount: -amount,
    date,
    originalAmount: null,
    originalCurrency: null,
    scraped: true,
    arrivalOnly: false,
    ...extra,
  };
}

/** One charge a month on `day`, for the 2026 months given. */
function monthly(
  description: string,
  months: number[],
  day: number,
  amounts: number | number[],
  extra?: Partial<ChargeRow>
) {
  return months.map((month, i) =>
    charge(
      description,
      `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      Array.isArray(amounts) ? amounts[i] : amounts,
      extra
    )
  );
}

/** The last day read, or the stretches read when there is a hole. */
interface Reach {
  scraped?: string | null;
  entered?: string | null;
  stretches?: Stretch[];
}
const readUntil = (to: string | null): Stretch[] => (to ? [{ from: "2025-01-01", to }] : []);

function detect(
  rows: ChargeRow[],
  {
    today = TODAY,
    scraped = today,
    entered = null,
    stretches,
  }: Reach & { today?: string } = {}
) {
  return detectRecurringCharges(rows, {
    today,
    coverage: new Map([
      ["card", { scraped: stretches ?? readUntil(scraped), entered: readUntil(entered) }],
    ]),
  });
}

describe("detectRecurringCharges", () => {
  it("finds a subscription with its day, cost and the charges behind it", () => {
    const rows = monthly("STREAMING FICTICIO 1234", [3, 4, 5, 6], 10, 9990);

    const found = detect(rows);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      day: 10,
      monthly: 9990,
      yearly: 119_880,
      variable: false,
      priceChange: null,
      status: "ok",
      expectedDate: "2026-07-10",
      suggestedName: "Streaming Ficticio",
    });
    expect(found[0].occurrences.map((o) => o.id)).toEqual(rows.map((r) => r.id).reverse());
  });

  it("needs three charges", () => {
    expect(detect(monthly("STREAMING FICTICIO", [5, 6], 10, 9990))).toEqual([]);
  });

  it("reports a price rise and costs the new price", () => {
    const [found] = detect(
      monthly("STREAMING FICTICIO", [2, 3, 4, 5, 6], 10, [10_000, 10_000, 10_000, 11_200, 11_200])
    );

    expect(found.priceChange?.percent).toBeCloseTo(12);
    expect(found.priceChange?.since).toBe("2026-05-10");
    expect(found.monthly).toBe(11_200);
  });

  it("restarts at a price too far from the last one", () => {
    const [found] = detect(
      monthly("STREAMING FICTICIO", [1, 2, 3, 4, 5, 6], 10, [990, 990, 990, 9990, 9990, 9990])
    );

    expect(found.occurrences).toHaveLength(3);
    expect(found.priceChange).toBeNull();
  });

  it("accepts one skipped month", () => {
    expect(detect(monthly("GIMNASIO FICTICIO", [1, 2, 4, 5, 6], 5, 25_000))).toHaveLength(1);
  });

  it("keeps day 31 through shorter months", () => {
    const dates = ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"];

    const [found] = detect(dates.map((d) => charge("ARRIENDO FICTICIO", d, 300_000)));

    expect(found).toMatchObject({ day: 31, expectedDate: "2026-06-30", status: "ok" });
  });

  it("tells two subscriptions of one merchant apart", () => {
    const found = detect([
      ...monthly("TIENDA FICTICIA", [3, 4, 5, 6], 3, 990),
      ...monthly("TIENDA FICTICIA", [3, 4, 5, 6], 15, 5990),
    ]);

    expect(found.map((c) => [c.monthly, c.day])).toEqual([[5990, 15], [990, 3]]);
  });

  it("finds nothing under a gateway name shared by several merchants", () => {
    const rows = [
      ["2026-03-04", 12_300], ["2026-03-20", 45_000], ["2026-04-06", 12_900],
      ["2026-04-28", 8_000], ["2026-05-05", 12_500], ["2026-06-04", 12_700],
    ].map(([date, amount]) => charge("WEBPAY 77", date as string, amount as number));

    expect(detect(rows)).toEqual([]);
  });

  it("finds a plan of the same amount among a gateway's other purchases", () => {
    const plan = monthly("WEBPAY 77", [2, 3, 4, 5, 6], 8, 7990);

    const found = detect([
      ...plan,
      charge("WEBPAY 77", "2026-03-21", 31_000),
      charge("WEBPAY 77", "2026-05-02", 12_450),
    ]);

    expect(found.map((c) => c.occurrences.length)).toEqual([5]);
  });

  it.each([
    ["the same amount", () => 40_000],
    ["different amounts", (i: number) => 40_000 + ((i * 7919) % 30_000)],
  ])("ignores weekly supermarket purchases of %s", (_, amountOf) => {
    const start = Date.UTC(2026, 0, 3);
    const rows = Array.from({ length: 24 }, (_, i) =>
      charge(
        "SUPERMERCADO FICTICIO",
        new Date(start + i * 7 * 86_400_000).toISOString().slice(0, 10),
        amountOf(i)
      )
    );

    expect(detect(rows)).toEqual([]);
  });

  it.each([
    (i: number) => `TIENDA FICTICIA CUOTA ${i}/6`,
    (i: number) => `TIENDA FICTICIA 0${i}/06`,
    (i: number) => `TIENDA FICTICIA ${i} DE 6`,
    (i: number) => `TIENDA FICTICIA CUOTA NRO ${i}`,
    (i: number) => `TIENDA FICTICIA ${i}/012`,
    () => "TIENDA FICTICIA EN 6 CUOTAS",
  ])("ignores a purchase in instalments (%#)", (textOf) => {
    const rows = monthly("", [2, 3, 4, 5, 6], 10, 20_000).map((row, i) => ({
      ...row,
      description: textOf(i + 1),
    }));

    expect(detect(rows)).toEqual([]);
  });

  it("keeps a bill whose text carries a date or the word cuota", () => {
    const dated = monthly("", [2, 3, 4, 5, 6], 5, 20_000).map((row, i) => ({
      ...row,
      description: `LUZ FICTICIA 05/0${i + 2}`,
    }));
    const club = monthly("CUOTA GIMNASIO FICTICIO", [3, 4, 5, 6], 5, 20_000);

    expect(detect([...dated, ...club])).toHaveLength(2);
  });

  it.each(["REVERSA", "DEVOLUCION DE", "NOTA DE CREDITO", "ANULACION COMPRA"])(
    "does not count a charge given back as %s",
    (prefix) => {
      const rows = monthly("STREAMING FICTICIO", [4, 5, 6], 10, 9990);
      const refund = charge(`${prefix} STREAMING FICTICIO`, "2026-06-12", -9990);

      expect(detect([...rows, refund])).toEqual([]);
    }
  );

  it("recognises a dollar refund billed in pesos at another rate", () => {
    const usd = (originalAmount: number) => ({ originalAmount, originalCurrency: "USD" });
    const rows = monthly("NUBE FICTICIA", [4, 5, 6], 10, [9000, 9900, 9500], usd(-10));

    expect(detect([...rows, charge("NUBE FICTICIA", "2026-06-12", -9480, usd(10))])).toEqual([]);
  });

  it("keeps dollars in dollars, and reads a dollar price billed in pesos as one price", () => {
    const [card] = detect(
      monthly("NUBE FICTICIA", [4, 5, 6], 10, 9.99, { currency: "USD" })
    );
    expect(card).toMatchObject({ currency: "USD", monthly: 9.99, yearly: 119.88 });

    const [billed] = detect(
      monthly("NUBE FICTICIA", [4, 5, 6], 10, [9000, 9900, 9500], {
        originalAmount: -10,
        originalCurrency: "USD",
      })
    );
    expect(billed).toMatchObject({ currency: "CLP", monthly: 9500, variable: false });
  });

  it("averages a bill whose amount moves, and asks it for more charges", () => {
    const amounts = [30_000, 36_000, 28_000, 33_000, 38_000, 27_000];

    const [found] = detect(monthly("LUZ FICTICIA", [1, 2, 3, 4, 5, 6], 12, amounts));

    expect(found).toMatchObject({ variable: true, monthly: 32_000, priceChange: null });
    expect(detect(monthly("LUZ FICTICIA", [2, 3, 4, 5, 6], 12, amounts.slice(1)))).toEqual([]);
  });

  it.each([
    "GIRO CAJERO AUTOMATICO", "RETIRO EN EFECTIVO", "AVANCE EN EFECTIVO",
    "PAGO TARJETA DE CREDITO", "PAGO DE LA TARJETA", "PAGO LINEA DE CREDITO",
  ])("ignores cash and card payments (%s)", (text) => {
    expect(detect(monthly(text, [3, 4, 5, 6], 2, 200_000))).toEqual([]);
  });

  it.each(["PAGO EN LINEA LUZ FICTICIA", "PAGO STREAMING CON TARJETA 1234"])(
    "keeps a payment that is not to the bank (%s)",
    (text) => {
      expect(detect(monthly(text, [4, 5, 6], 2, 20_000))).toHaveLength(1);
    }
  );

  // A big shop near payday, months apart and for similar amounts.
  it("does not call monthly wire transfers a bill", () => {
    const amounts = [50000, 60000, 45000, 55000, 62000, 40000];
    const sent = (mcc: string) => monthly("ENVIO FICTICIO", [1, 2, 3, 4, 5, 6], 5, amounts, { mcc });

    expect(detect(sent("4829"))).toEqual([]);
    expect(detect(sent("4814"))).toHaveLength(1);
  });

  it("does not call a monthly supermarket trip a bill", () => {
    const trips = [
      ["2026-01-04", 58_000], ["2026-02-06", 71_000], ["2026-03-05", 64_000],
      ["2026-04-03", 52_000], ["2026-05-08", 75_000], ["2026-06-02", 61_000],
    ] as const;
    const rows = trips.map(([date, amount]) => charge("SUPERMERCADO FICTICIO", date, amount));
    expect(detect(rows)).toEqual([]);
    // Any amount that moves this much needs a sign of being a bill.
    const regular = rows.map((row, i) => ({
      ...row,
      description: "COMERCIO FICTICIO",
      date: `2026-0${i + 1}-05`,
    }));
    expect(detect(regular)).toEqual([]);
    expect(detect(regular.map((row) => ({ ...row, mcc: "4900" })))).toHaveLength(1);

    const bill = monthly("COMERCIO FICTICIO", [3, 4, 5, 6], 5, [60_000, 64_000, 57_000, 62_000]);
    expect(detect(bill)).toHaveLength(1);
    expect(detect(bill.map((row) => ({ ...row, mcc: "5411" })))).toEqual([]);
    expect(detect(bill.map((row) => ({ ...row, mcc: "4900" })))).toHaveLength(1);
  });

  it.each(["WEBPAY SANTIAGO CL", "TRANSBANK WEBPAY PLUS", "MERCADO PAGO PROVIDENCIA CHL", "MERPAGO SAN MIGUEL"])(
    "reads %s as a gateway even on a regular day",
    (text) => {
      const amounts = [12_000, 13_000, 15_000, 11_000, 14_000, 12_500];

      expect(detect(monthly(text, [1, 2, 3, 4, 5, 6], 5, amounts))).toEqual([]);
    }
  );
});

describe("a charge that did not arrive", () => {
  const rows = () => monthly("STREAMING FICTICIO", [1, 2, 3, 4, 5], 5, 9990);
  const statusOn = (
    today: string,
    options: Reach = {},
    extra: ChargeRow[] = []
  ) => detect([...rows(), ...extra], { today, ...options }).map((c) => c.status);

  it("waits for the margin", () => {
    expect(statusOn("2026-06-12")).toEqual(["ok"]);
    expect(statusOn("2026-06-13")).toEqual(["missing"]);
  });

  it("is not claimed when the data does not reach that far", () => {
    expect(statusOn("2026-06-18", { scraped: "2026-06-12" })).toEqual(["unknown"]);
    expect(statusOn("2026-06-18", { scraped: null })).toEqual(["unknown"]);
  });

  it("is not claimed when nobody read the days it could have come on", () => {
    const hole = [
      { from: "2026-01-01", to: "2026-05-20" },
      { from: "2026-06-14", to: "2026-06-18" },
    ];
    expect(statusOn("2026-06-18", { stretches: hole })).toEqual(["unknown"]);

    // July was read, so July is the month it can answer for.
    hole[1].to = "2026-07-14";
    expect(detect(rows(), { today: "2026-07-14", stretches: hole })).toMatchObject([
      { status: "missing", expectedDate: "2026-07-05" },
    ]);
  });

  it("turns stale when the data stays behind for months", () => {
    expect(statusOn("2026-08-12", { scraped: "2026-06-01" })).toEqual(["unknown"]);
    expect(statusOn("2026-08-13", { scraped: "2026-06-01" })).toEqual(["stale"]);
  });

  it("forgets a charge missed long ago", () => {
    const old = { from: "2026-01-01", to: "2026-06-20" };
    const on = (today: string, stretches: Stretch[]) => statusOn(today, { stretches });

    expect(on("2026-07-14", [old])).toEqual(["missing"]);
    expect(on("2026-12-18", [old])).toEqual(["stale"]);
    expect(on("2026-12-18", [old, { from: "2026-07-20", to: "2026-12-18" }])).toEqual([]);
  });

  it("does not take a purchase ahead of the due day for next month's charge", () => {
    const shop = [charge("STREAMING FICTICIO", "2026-05-27", 30_000)];

    expect(detect([...rows(), ...shop], { today: "2026-05-28" })[0].expectedDate).toBe("2026-06-05");
    expect(statusOn("2026-06-13", {}, shop)).toEqual(["missing"]);
  });

  it("reads a file's own reach, not the scraper's, for imported movements", () => {
    const imported = rows().map((row) => ({ ...row, scraped: false }));
    const on = (entered: string) =>
      detect(imported, { scraped: "2026-06-18", entered }).map((c) => c.status);

    expect(on("2026-05-30")).toEqual(["unknown"]);
    expect(on("2026-06-14")).toEqual(["missing"]);
  });

  it.each<[string, Partial<ChargeRow>]>([
    ["is pending, marked as a transfer or deleted by hand", { arrivalOnly: true }],
    ["moved to another card", { productId: "other" }],
    ["came with another price", { amount: -30_000 }],
  ])("is not claimed when it %s", (_, extra) => {
    expect(
      statusOn(TODAY, {}, [charge("STREAMING FICTICIO", "2026-06-06", 9990, extra)])
    ).toEqual(["ok"]);
  });

  it("leaves the list after a second month without it", () => {
    expect(statusOn("2026-07-12")).toEqual(["missing"]);
    expect(statusOn("2026-07-13")).toEqual([]);
  });

  it("is not claimed when it came under a longer or shorter text", () => {
    const before = monthly("STREAMING FICTICIO SANTIAGO", [1, 2, 3, 4, 5], 5, 9990);

    const renamed = [...before, charge("DL*STREAMING FICTICIO", "2026-06-05", 9990)];
    expect(detect(renamed)[0].status).toBe("ok");
    const cut = [...before, charge("DLSTREAMING FICTI", "2026-06-05", 9990)];
    expect(detect(cut)[0].status).toBe("ok");
    const inDollars = { originalAmount: -9.99, originalCurrency: "USD" };
    const withOriginal = [...before, charge("STREAMING FICTICIO", "2026-06-05", 9990, inDollars)];
    expect(detect(withOriginal)[0].status).toBe("ok");
    const otherPrice = [...before, charge("STREAMING FICTICIO", "2026-06-05", 4990)];
    expect(detect(otherPrice)[0].status).toBe("missing");
    const otherShop = [...before, charge("TIENDA SANTIAGO", "2026-06-05", 9990)];
    expect(detect(otherShop)[0].status).toBe("missing");
  });

  it("is still claimed when the similar name is a subscription of its own", () => {
    const rows = [
      ...monthly("STREAMING FICTICIO MUSICA", [1, 2, 3, 4, 5], 5, 9990),
      ...monthly("STREAMING FICTICIO", [1, 2, 3, 4, 5, 6], 5, 9990),
    ];

    expect(detect(rows).map((c) => c.status).sort()).toEqual(["missing", "ok"]);
  });

  it("ends, not stale, when another source keeps reading the product", () => {
    const rows = monthly("STREAMING FICTICIO", [1, 2, 3], 5, 9990, { scraped: false });

    expect(detect(rows, { today: "2026-12-18", entered: "2026-03-31" })).toEqual([]);
    expect(
      detect(rows, { today: "2026-12-18", scraped: null, entered: "2026-03-31" })[0].status
    ).toBe("stale");
  });

  it("stays stale when the other source read none of the missing months", () => {
    const rows = monthly("STREAMING FICTICIO", [1, 2, 3], 5, 9990);
    const coverage = new Map([
      [
        "card",
        {
          scraped: [{ from: "2025-01-01", to: "2026-03-20" }],
          entered: [{ from: "2026-11-20", to: "2026-11-20" }],
        },
      ],
    ]);

    expect(detectRecurringCharges(rows, { today: "2026-12-18", coverage })[0].status).toBe("stale");
  });

  it("leaves the list when only unrelated purchases follow", () => {
    const shop = ["06-08", "07-02", "08-07", "09-03"].map((d, i) =>
      charge("STREAMING FICTICIO", `2026-${d}`, 20_000 + i * 9000)
    );

    expect(statusOn("2026-09-08", {}, shop)).toEqual([]);
  });
});

describe("matchBudgetItems", () => {
  const found = (id: string, label: string, monthlyClp: number | null) => ({
    id,
    label,
    description: label,
    suggestedName: label,
    monthlyClp,
  });
  const item = (id: string, name: string, amount: number, activeTo: string | null = null) => ({
    id,
    name,
    amount,
    activeFrom: null,
    activeTo,
  });
  const match = (...args: [Parameters<typeof matchBudgetItems>[0], ReturnType<typeof item>[]]) =>
    Object.fromEntries(matchBudgetItems(...args, TODAY));

  it("recognises an item by name, whatever its amount when the name is the same", () => {
    expect(
      match([found("a", "GIMNASIO FICTICIO 123", 25_000)], [item("i", "Gimnasio ficticio", 9000)])
    ).toEqual({ a: { id: "i", name: "Gimnasio ficticio", named: true } });
  });

  it("recognises a name too short to compare by words", () => {
    expect(match([found("a", "3M", 9990)], [item("i", "3m", 9500)]).a.named).toBe(true);
  });

  it("asks a partly matching name for a similar amount", () => {
    const charges = [found("a", "GIMNASIO FICTICIO CENTRO", 25_000)];

    expect(match(charges, [item("i", "Gimnasio", 24_000)]).a.named).toBe(true);
    expect(match(charges, [item("i", "Gimnasio", 90_000)])).toEqual({});
  });

  it("only hints at an item of the same amount and another name", () => {
    expect(match([found("a", "ENERGIA FICTICIA", 31_000)], [item("i", "Luz", 31_000)])).toEqual({
      a: { id: "i", name: "Luz", named: false },
    });
  });

  it("gives each item to one charge, the closest in amount", () => {
    const charges = [found("a", "TIENDA FICTICIA", 990), found("b", "TIENDA FICTICIA", 5990)];

    expect(match(charges, [item("i", "Tienda ficticia", 6000)])).toEqual({
      b: { id: "i", name: "Tienda ficticia", named: true },
    });
  });

  it("ignores ended items", () => {
    expect(
      match([found("a", "GIMNASIO FICTICIO", 9000)], [item("i", "Gimnasio ficticio", 9000, "2026-05-31")])
    ).toEqual({});
  });
});
