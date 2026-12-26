// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

// Panels opened without a SheetTrigger, one on top of the other, as a
// movement's panel over a category's or a rubro's.
function Panels() {
  const [panel, setPanel] = useState(false);
  const [movement, setMovement] = useState(false);
  const [listed, setListed] = useState(true);
  return (
    <>
      <button onClick={() => setPanel(true)}>Rubro</button>
      <Sheet open={panel} onOpenChange={setPanel}>
        <SheetContent>
          <SheetTitle>Panel</SheetTitle>
          <SheetDescription>Prueba</SheetDescription>
          {listed && <button onClick={() => setMovement(true)}>Fila</button>}
        </SheetContent>
      </Sheet>
      <Sheet open={movement} onOpenChange={setMovement}>
        <SheetContent>
          <SheetTitle>Movimiento</SheetTitle>
          <SheetDescription>Prueba</SheetDescription>
          <button onClick={() => setListed(false)}>Mover</button>
        </SheetContent>
      </Sheet>
    </>
  );
}

const open = (name: string) => {
  const control = screen.getByRole("button", { name });
  control.focus();
  fireEvent.click(control);
  return control;
};
const escape = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });
/** Radix hands the focus over in a timeout. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

afterEach(cleanup);

describe("the focus after closing a panel", () => {
  it("returns to what opened each one", async () => {
    render(<Panels />);
    const link = open("Rubro");
    const row = open("Fila");
    escape();
    await settled();
    expect(document.activeElement).toBe(row);
    escape();
    await settled();
    expect(document.activeElement).toBe(link);
  });

  it("stays in the panel below when the row is gone", async () => {
    render(<Panels />);
    open("Rubro");
    open("Fila");
    fireEvent.click(screen.getByRole("button", { name: "Mover" }));
    escape();
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Panel" }));
  });
});
