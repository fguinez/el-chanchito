import { describe, expect, it } from "vitest";
import { chipKeyAction } from "@/components/automations/chip-keys";

const idle = { query: "", count: 3, selection: null };
const sel = (anchor: number, focus = anchor, count = 3) => ({
  query: "",
  count,
  selection: { anchor, focus },
});
const at = (index: number, count = 3) => sel(index, index, count);
const select = (anchor: number, focus = anchor) => ({ type: "select", anchor, focus });

describe("chipKeyAction", () => {
  it.each(["ArrowLeft", "Backspace"])("%s on an empty query highlights the last chip", (key) => {
    expect(chipKeyAction({ key }, idle)).toEqual(select(2));
  });

  it.each(["ArrowLeft", "Backspace"])("%s with a query does nothing", (key) => {
    expect(chipKeyAction({ key }, { ...idle, query: "ban" })).toBeNull();
  });

  it("does nothing without chips", () => {
    expect(chipKeyAction({ key: "Backspace" }, { ...idle, count: 0 })).toBeNull();
  });

  it.each(["ArrowRight", "Delete", "Escape", "a"])("%s without a highlight does nothing", (key) => {
    expect(chipKeyAction({ key }, idle)).toBeNull();
  });

  it("moves left and stops at the first chip", () => {
    expect(chipKeyAction({ key: "ArrowLeft" }, at(2))).toEqual(select(1));
    expect(chipKeyAction({ key: "ArrowLeft" }, at(0))).toEqual(select(0));
  });

  it("moves right and clears past the last chip", () => {
    expect(chipKeyAction({ key: "ArrowRight" }, at(0))).toEqual(select(1));
    expect(chipKeyAction({ key: "ArrowRight" }, at(2))).toEqual({ type: "clear" });
  });

  it.each(["Backspace", "Delete"])("%s removes the highlighted chip", (key) => {
    expect(chipKeyAction({ key }, at(1))).toEqual({ type: "remove", from: 1, to: 1, next: 1 });
    expect(chipKeyAction({ key }, at(2))).toEqual({ type: "remove", from: 2, to: 2, next: 1 });
    expect(chipKeyAction({ key }, at(0, 1))).toEqual({ type: "remove", from: 0, to: 0, next: null });
  });

  it.each(["Escape", "a", "Ñ", "1", " "])("%j clears the highlight", (key) => {
    expect(chipKeyAction({ key }, at(1))).toEqual({ type: "clear" });
    expect(chipKeyAction({ key }, sel(0, 2))).toEqual({ type: "clear" });
  });

  it.each(["Tab", "Shift", "Enter", "ArrowUp"])("%s keeps the highlight", (key) => {
    expect(chipKeyAction({ key }, at(1))).toBeNull();
  });

  it.each(["ArrowLeft", "Backspace"])("a held %s does not enter the chips", (key) => {
    expect(chipKeyAction({ key, repeat: true }, idle)).toBeNull();
    expect(chipKeyAction({ key, repeat: true, shiftKey: true }, idle)).toBeNull();
  });

  it.each(["Backspace", "Delete"])("a held %s does not remove chips", (key) => {
    expect(chipKeyAction({ key, repeat: true }, at(1))).toBeNull();
    expect(chipKeyAction({ key, repeat: true }, sel(0, 2))).toBeNull();
  });

  it("a held arrow keeps moving between chips", () => {
    expect(chipKeyAction({ key: "ArrowLeft", repeat: true }, at(2))).toEqual(select(1));
    expect(chipKeyAction({ key: "ArrowRight", repeat: true }, at(0))).toEqual(select(1));
  });

  it("Shift with a letter still clears the highlight", () => {
    expect(chipKeyAction({ key: "A", shiftKey: true }, at(1))).toEqual({ type: "clear" });
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }])(
    "ignores modifier combos (%j)",
    (mods) => {
      expect(chipKeyAction({ key: "Backspace", ...mods }, idle)).toBeNull();
      expect(chipKeyAction({ key: "Backspace", ...mods }, at(1))).toBeNull();
      expect(chipKeyAction({ key: "ArrowLeft", ...mods }, at(1))).toBeNull();
      expect(chipKeyAction({ key: "c", ...mods }, at(1))).toBeNull();
    }
  );

  describe("select all", () => {
    it.each([{ metaKey: true }, { ctrlKey: true }])("%j+A selects every chip", (mods) => {
      expect(chipKeyAction({ key: "a", ...mods }, idle)).toEqual(select(0, 2));
      expect(chipKeyAction({ key: "A", ...mods }, at(1))).toEqual(select(0, 2));
      expect(chipKeyAction({ key: "a", repeat: true, ...mods }, sel(0, 2))).toEqual(select(0, 2));
    });

    it("leaves the query and an empty list to the input", () => {
      expect(chipKeyAction({ key: "a", metaKey: true }, { ...idle, query: "ban" })).toBeNull();
      expect(chipKeyAction({ key: "a", ctrlKey: true }, { ...idle, count: 0 })).toBeNull();
    });

    it("ignores Alt+Cmd+A", () => {
      expect(chipKeyAction({ key: "a", metaKey: true, altKey: true }, idle)).toBeNull();
    });
  });

  describe("Shift+arrows", () => {
    it("Shift+ArrowLeft from idle highlights the last chip", () => {
      expect(chipKeyAction({ key: "ArrowLeft", shiftKey: true }, idle)).toEqual(select(2));
    });

    it.each(["ArrowRight", "Backspace", "Delete"])("Shift+%s from idle does nothing", (key) => {
      expect(chipKeyAction({ key, shiftKey: true }, idle)).toBeNull();
    });

    it("extends from the anchor and shrinks back across it", () => {
      const shift = (key: string, anchor: number, focus: number) =>
        chipKeyAction({ key, shiftKey: true }, sel(anchor, focus, 4));
      expect(shift("ArrowLeft", 3, 3)).toEqual(select(3, 2));
      expect(shift("ArrowLeft", 3, 2)).toEqual(select(3, 1));
      expect(shift("ArrowRight", 3, 1)).toEqual(select(3, 2));
      expect(shift("ArrowRight", 1, 1)).toEqual(select(1, 2));
      expect(shift("ArrowLeft", 1, 2)).toEqual(select(1, 1));
      expect(shift("ArrowLeft", 1, 1)).toEqual(select(1, 0));
    });

    it("clamps at both ends instead of leaving", () => {
      expect(chipKeyAction({ key: "ArrowLeft", shiftKey: true }, sel(2, 0))).toEqual(select(2, 0));
      expect(chipKeyAction({ key: "ArrowRight", shiftKey: true }, sel(0, 2))).toEqual(select(0, 2));
    });

    it("keeps extending while held", () => {
      expect(chipKeyAction({ key: "ArrowLeft", shiftKey: true, repeat: true }, at(2))).toEqual(
        select(2, 1)
      );
    });
  });

  describe("with several chips selected", () => {
    it("plain arrows collapse the range", () => {
      expect(chipKeyAction({ key: "ArrowLeft" }, sel(3, 1, 5))).toEqual(select(0));
      expect(chipKeyAction({ key: "ArrowLeft" }, sel(0, 2))).toEqual(select(0));
      expect(chipKeyAction({ key: "ArrowRight" }, sel(3, 1, 5))).toEqual(select(4));
      expect(chipKeyAction({ key: "ArrowRight" }, sel(0, 2))).toEqual({ type: "clear" });
    });

    it.each([
      { key: "Backspace" },
      { key: "Delete" },
      { key: "Backspace", shiftKey: true },
      { key: "Delete", shiftKey: true },
    ])("%j removes the range", (event) => {
      expect(chipKeyAction(event, sel(3, 1, 5))).toEqual({ type: "remove", from: 1, to: 3, next: 1 });
      expect(chipKeyAction(event, sel(2, 4, 5))).toEqual({ type: "remove", from: 2, to: 4, next: 1 });
      expect(chipKeyAction(event, sel(0, 2))).toEqual({ type: "remove", from: 0, to: 2, next: null });
    });
  });
});
