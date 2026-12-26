import { describe, expect, it } from "vitest";
import { csvKeyer } from "@/lib/csv-import-key";

// Every description, date and amount is synthetic.

const row = { date: "2026-03-05", description: "COMPRA ÑUÑOA DEMO", amount: -999_999 };

describe("csvKeyer", () => {
  it("hashes date, description and amount", () => {
    // test_csv_import_keys_db.py checks V061's SQL against this same value.
    expect(csvKeyer()(row)).toBe("csv_e74b614cc9bd17249a84119c37c7494cdf0574124a55fd9bfadf882cccc49d78_0");
  });

  it.each([
    ["date", { ...row, date: "2026-03-06" }],
    ["end of the description", { ...row, description: "COMPRA ÑUÑOA DEMO 2" }],
    ["amount", { ...row, amount: -1_000_000 }],
  ])("tells apart rows that differ in the %s", (_field, other) => {
    const keyOf = csvKeyer();

    expect(keyOf(other)).not.toBe(keyOf(row));
  });

  it("numbers identical rows and restarts on each file", () => {
    const first = csvKeyer();
    const second = csvKeyer();
    const keys = [first(row), first(row)];

    expect(new Set(keys).size).toBe(2);
    expect([second(row), second(row)]).toEqual(keys);
  });
});
