// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";

// jsdom has no layout, so the widths and the resize events are simulated.

const layout = { container: 300, table: 300 };
let resize: () => void;

beforeEach(() => {
  layout.table = 300;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => layout.container
  );
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
    () => layout.table
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {
        resize();
      }
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderTable = (label?: string) =>
  render(
    <Table aria-label={label}>
      <TableBody>
        <TableRow>
          <TableCell>Celda</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );

describe("Table", () => {
  it("is a named tab stop while it scrolls sideways", () => {
    layout.table = 900;

    renderTable("Movimientos");

    const region = screen.getByRole("region", { name: "Movimientos" });
    expect(region.tabIndex).toBe(0);
    expect(region.classList).toContain("overflow-x-auto");
    expect(region.contains(screen.getByRole("table", { name: "Movimientos" }))).toBe(true);
  });

  it("is not a tab stop while it fits, and follows its size", () => {
    renderTable("Movimientos");
    const container = screen.getByRole("table", { name: "Movimientos" }).parentElement!;
    expect(screen.queryByRole("region")).toBeNull();
    expect(container.hasAttribute("tabindex")).toBe(false);

    layout.table = 900;
    act(() => resize());
    expect(container.tabIndex).toBe(0);

    layout.table = 300;
    act(() => resize());
    expect(screen.queryByRole("region")).toBeNull();
    expect(container.hasAttribute("tabindex")).toBe(false);
  });

  it("adds no nameless tab stop", () => {
    layout.table = 900;

    renderTable();

    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByRole("table").parentElement!.hasAttribute("tabindex")).toBe(false);
  });
});
