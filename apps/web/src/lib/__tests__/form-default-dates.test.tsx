import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import ExpensesPage from "@/app/(dashboard)/expenses/page";
import TransfersPage from "@/app/(dashboard)/transfers/page";
import { formatLocalDate } from "@/lib/monitors/dates";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

// vitest.config.ts pins TZ=America/Santiago (UTC-4 in winter, UTC-3 in summer).
const INSTANTS = [
  ["22:30 on 24 December (UTC-3)", "2026-12-25T01:30:00Z", "2026-12-24"],
  ["22:30 on 15 June (UTC-4)", "2026-06-16T02:30:00Z", "2026-06-15"],
  ["22:30 on a winter month end", "2026-07-01T02:30:00Z", "2026-06-30"],
  ["22:30 on New Year's Eve", "2027-01-01T01:30:00Z", "2026-12-31"],
  ["just past midnight", "2026-12-25T03:30:00Z", "2026-12-25"],
] as const;

/** The value of the page's only date input, as first rendered. */
function defaultDate(html: string): string | undefined {
  const inputs = html.match(/<input[^>]*type="date"[^>]*>/g) ?? [];
  expect(inputs).toHaveLength(1);
  return inputs[0]?.match(/value="([^"]*)"/)?.[1];
}

describe("the Chilean calendar day", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(INSTANTS)("at %s", (_label, iso, day) => {
    beforeEach(() => {
      vi.setSystemTime(new Date(iso));
    });

    it("is what formatLocalDate returns", () => {
      expect(formatLocalDate(new Date())).toBe(day);
    });

    it("is the new expense's default date", () => {
      expect(defaultDate(renderToString(<ExpensesPage />))).toBe(day);
    });

    it("is the new transfer's default date", () => {
      expect(defaultDate(renderToString(<TransfersPage />))).toBe(day);
    });
  });
});
