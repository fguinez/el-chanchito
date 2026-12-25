import { describe, expect, it } from "vitest";
import { formatClpInput, isClpPrefix, parseClpInput } from "@/lib/clp-input";

describe("parseClpInput", () => {
  it.each([
    ["45.000", 45_000],
    ["45000", 45_000],
    ["$ 45.000", 45_000],
    ["$45.000", 45_000],
    [" 45.000 ", 45_000],
    ["45 000", 45_000],
    ["$ 2 500 000", 2_500_000],
    ["45.000 $", 45_000],
    ["2.500.000", 2_500_000],
    ["999", 999],
    ["0", 0],
    ["-0", 0],
    ["-45.000", -45_000],
    ["$ -45.000", -45_000],
    ["2147483647", 2_147_483_647],
  ])("reads %j as %d", (raw, value) => {
    expect(parseClpInput(raw)).toEqual({ ok: true, value });
  });

  it.each([
    "45.00",
    "45.0",
    "45.",
    "45,000",
    "45,50",
    "45000,50",
    "45000.000",
    "4.50.000",
    "0.500",
    "0500",
    "1e3",
    "--1",
    "abc",
    "12 5",
    "45 00",
    "45 000.000",
    "4$5",
  ])("refuses the ambiguous or malformed %j", (raw) => {
    expect(parseClpInput(raw)).toEqual({ ok: false, reason: "format" });
  });

  it.each(["", "   ", "$"])("tells %j apart as empty", (raw) => {
    expect(parseClpInput(raw)).toEqual({ ok: false, reason: "empty" });
  });

  it.each(["2147483648", "-2147483648"])("refuses %j as out of range", (raw) => {
    expect(parseClpInput(raw)).toEqual({ ok: false, reason: "range" });
  });

  it("takes a wider bound", () => {
    expect(parseClpInput("9.999.999.999", 1e13)).toEqual({
      ok: true,
      value: 9_999_999_999,
    });
  });

  it.each([0, 999, 2_500, 999_999, 2_500_000, -999_999])(
    "reads back what formatClpInput writes for %d",
    (value) => {
      expect(parseClpInput(formatClpInput(value))).toEqual({ ok: true, value });
    }
  );
});

describe("isClpPrefix", () => {
  it.each(["", "2", "2.", "2.5", "2.50", "2.500", "2.500.", "2.500.0", "$ 2.500.000", "2 500 0", "0"])(
    "lets %j through while typing",
    (raw) => {
      expect(isClpPrefix(raw)).toBe(true);
    }
  );

  it.each(["abc", "2,5", "0.5", "05", "2.5000", "-1", "2.500.0000", "2 5000"])(
    "flags %j at once",
    (raw) => {
      expect(isClpPrefix(raw)).toBe(false);
    }
  );
});
