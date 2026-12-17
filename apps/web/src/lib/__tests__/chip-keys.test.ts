import { describe, expect, it } from "vitest";
import { chipKeyAction } from "@/components/automations/chip-keys";

const idle = { query: "", count: 3, highlighted: null };
const at = (highlighted: number, count = 3) => ({ query: "", count, highlighted });

describe("chipKeyAction", () => {
  it.each(["ArrowLeft", "Backspace"])("%s on an empty query highlights the last chip", (key) => {
    expect(chipKeyAction({ key }, idle)).toEqual({ type: "highlight", index: 2 });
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
    expect(chipKeyAction({ key: "ArrowLeft" }, at(2))).toEqual({ type: "highlight", index: 1 });
    expect(chipKeyAction({ key: "ArrowLeft" }, at(0))).toEqual({ type: "highlight", index: 0 });
  });

  it("moves right and clears past the last chip", () => {
    expect(chipKeyAction({ key: "ArrowRight" }, at(0))).toEqual({ type: "highlight", index: 1 });
    expect(chipKeyAction({ key: "ArrowRight" }, at(2))).toEqual({ type: "clear" });
  });

  it.each(["Backspace", "Delete"])("%s removes the highlighted chip", (key) => {
    expect(chipKeyAction({ key }, at(1))).toEqual({ type: "remove", index: 1, next: 1 });
    expect(chipKeyAction({ key }, at(2))).toEqual({ type: "remove", index: 2, next: 1 });
    expect(chipKeyAction({ key }, at(0, 1))).toEqual({ type: "remove", index: 0, next: null });
  });

  it.each(["Escape", "a", "Ñ", "1", " "])("%j clears the highlight", (key) => {
    expect(chipKeyAction({ key }, at(1))).toEqual({ type: "clear" });
  });

  it.each(["Tab", "Shift", "Enter", "ArrowUp"])("%s keeps the highlight", (key) => {
    expect(chipKeyAction({ key }, at(1))).toBeNull();
  });

  it.each(["ArrowLeft", "Backspace"])("a held %s does not enter the chips", (key) => {
    expect(chipKeyAction({ key, repeat: true }, idle)).toBeNull();
  });

  it.each(["Backspace", "Delete"])("a held %s does not remove chips", (key) => {
    expect(chipKeyAction({ key, repeat: true }, at(1))).toBeNull();
  });

  it("a held arrow keeps moving between chips", () => {
    expect(chipKeyAction({ key: "ArrowLeft", repeat: true }, at(2))).toEqual({
      type: "highlight",
      index: 1,
    });
    expect(chipKeyAction({ key: "ArrowRight", repeat: true }, at(0))).toEqual({
      type: "highlight",
      index: 1,
    });
  });

  it.each(["ArrowLeft", "ArrowRight", "Backspace", "Delete"])("ignores Shift+%s", (key) => {
    expect(chipKeyAction({ key, shiftKey: true }, idle)).toBeNull();
    expect(chipKeyAction({ key, shiftKey: true }, at(1))).toBeNull();
  });

  it("Shift with a letter still clears the highlight", () => {
    expect(chipKeyAction({ key: "A", shiftKey: true }, at(1))).toEqual({ type: "clear" });
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }])(
    "ignores modifier combos (%j)",
    (mods) => {
      expect(chipKeyAction({ key: "Backspace", ...mods }, idle)).toBeNull();
      expect(chipKeyAction({ key: "Backspace", ...mods }, at(1))).toBeNull();
      expect(chipKeyAction({ key: "a", ...mods }, at(1))).toBeNull();
    }
  );
});
