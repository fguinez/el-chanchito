import { describe, expect, it } from "vitest";
import {
  formatImpliedRate,
  formatOriginalLine,
  originalAmountFrom,
} from "../original-amount";

// Synthetic figures only.
describe("originalAmountFrom", () => {
  it("reads a stored pair, from a number or a NUMERIC string", () => {
    expect(originalAmountFrom("-1000.00", "MXN")).toEqual({
      amount: -1000,
      currency: "MXN",
    });
    expect(originalAmountFrom(-12.5, "EUR")).toEqual({
      amount: -12.5,
      currency: "EUR",
    });
  });

  it("is null when the source gave no pair", () => {
    expect(originalAmountFrom(null, null)).toBeNull();
    expect(originalAmountFrom(null, "MXN")).toBeNull();
  });
});

describe("formatImpliedRate", () => {
  it("prices the billed unit when the merchant's currency is weaker", () => {
    expect(
      formatImpliedRate({ amount: -1000, currency: "MXN" }, -50.5, "USD")
    ).toBe("1 USD = 19.80 MXN");
  });

  it("prices the merchant's unit when it is the stronger one", () => {
    expect(
      formatImpliedRate({ amount: -10, currency: "USD" }, -9999, "CLP")
    ).toBe("1 USD = $999,90");
  });

  it("keeps two decimals for a counter currency without minor units", () => {
    expect(
      formatImpliedRate({ amount: -15037, currency: "JPY" }, -100, "USD")
    ).toBe("1 USD = 150.37 JPY");
  });

  it("is null when both amounts are in one currency", () => {
    expect(
      formatImpliedRate({ amount: -1000, currency: "CLP" }, -999, "CLP")
    ).toBeNull();
  });

  it("is null when an amount is zero", () => {
    expect(formatImpliedRate({ amount: 0, currency: "MXN" }, -1, "USD")).toBe(
      null
    );
  });
});

describe("formatOriginalLine", () => {
  it("shows the unsigned original amount with the implied rate", () => {
    expect(
      formatOriginalLine({ amount: -1000, currency: "MXN" }, -50.5, "USD")
    ).toBe("1,000.00 MXN · 1 USD = 19.80 MXN");
  });
});
