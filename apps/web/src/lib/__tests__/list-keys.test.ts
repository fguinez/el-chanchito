import { describe, expect, it } from "vitest";
import {
  listKeyAction,
  searchKeyAction,
  treeKeyAction,
} from "@/components/automations/list-keys";

const mods = [{ ctrlKey: true }, { metaKey: true }, { altKey: true }];

describe("searchKeyAction", () => {
  const typed = { query: "ban", results: 2, items: 3 };

  it("Enter picks the first result of a query", () => {
    expect(searchKeyAction({ key: "Enter" }, typed)).toEqual({ type: "pick" });
  });

  it.each([
    { ...typed, query: "" },
    { ...typed, query: "   " },
    { ...typed, results: 0 },
  ])("Enter with nothing to pick is swallowed (%j)", (state) => {
    expect(searchKeyAction({ key: "Enter" }, state)).toEqual({ type: "none" });
  });

  it("a held Enter does not pick again", () => {
    expect(searchKeyAction({ key: "Enter", repeat: true }, typed)).toEqual({ type: "none" });
  });

  it("ArrowDown moves into the list when it has items", () => {
    expect(searchKeyAction({ key: "ArrowDown" }, typed)).toEqual({ type: "list" });
    expect(searchKeyAction({ key: "ArrowDown" }, { ...typed, query: "" })).toEqual({ type: "list" });
    expect(searchKeyAction({ key: "ArrowDown" }, { ...typed, items: 0 })).toBeNull();
  });

  it.each([...mods, { shiftKey: true }])("ignores modifiers (%j)", (m) => {
    expect(searchKeyAction({ key: "Enter", ...m }, typed)).toBeNull();
    expect(searchKeyAction({ key: "ArrowDown", ...m }, typed)).toBeNull();
  });

  it.each(["a", "ArrowUp", "Tab", "Escape"])("leaves %s alone", (key) => {
    expect(searchKeyAction({ key }, typed)).toBeNull();
  });
});

describe("listKeyAction", () => {
  const at = (index: number, hasSearch = true) => ({ index, count: 4, hasSearch });
  const focus = (index: number) => ({ type: "focus", index });

  it("Enter toggles, once per press", () => {
    expect(listKeyAction({ key: "Enter" }, at(1))).toEqual({ type: "toggle" });
    expect(listKeyAction({ key: "Enter", repeat: true }, at(1))).toEqual({ type: "none" });
  });

  it("leaves Space and Tab to the browser", () => {
    expect(listKeyAction({ key: " " }, at(1))).toBeNull();
    expect(listKeyAction({ key: "Tab" }, at(1))).toBeNull();
    expect(listKeyAction({ key: "Tab", shiftKey: true }, at(1))).toBeNull();
  });

  it("arrows move and stop at the last checkbox", () => {
    expect(listKeyAction({ key: "ArrowDown" }, at(1))).toEqual(focus(2));
    expect(listKeyAction({ key: "ArrowDown" }, at(3))).toEqual(focus(3));
    expect(listKeyAction({ key: "ArrowUp" }, at(2))).toEqual(focus(1));
  });

  it("ArrowUp on the first goes back to the search box, if any", () => {
    expect(listKeyAction({ key: "ArrowUp" }, at(0))).toEqual({ type: "search" });
    expect(listKeyAction({ key: "ArrowUp" }, at(0, false))).toEqual(focus(0));
  });

  it("Home and End jump to the ends", () => {
    expect(listKeyAction({ key: "Home" }, at(2))).toEqual(focus(0));
    expect(listKeyAction({ key: "End" }, at(0))).toEqual(focus(3));
  });

  it.each(["a", "Ñ", "1"])("%s goes back to typing", (key) => {
    expect(listKeyAction({ key }, at(2))).toEqual({ type: "search", append: key });
    expect(listKeyAction({ key }, at(2, false))).toBeNull();
  });

  it("Shift with a letter still types", () => {
    expect(listKeyAction({ key: "B", shiftKey: true }, at(0))).toEqual({
      type: "search",
      append: "B",
    });
  });

  it("Backspace returns to the search box without editing", () => {
    expect(listKeyAction({ key: "Backspace" }, at(2))).toEqual({ type: "search" });
    expect(listKeyAction({ key: "Backspace" }, at(2, false))).toBeNull();
  });

  it.each(mods)("ignores modifier combos (%j)", (m) => {
    for (const key of ["Enter", "ArrowDown", "Home", "a", "Backspace"]) {
      expect(listKeyAction({ key, ...m }, at(1))).toBeNull();
    }
  });

  it("ignores Shift with navigation keys and Enter", () => {
    for (const key of ["Enter", "ArrowDown", "ArrowUp", "End"]) {
      expect(listKeyAction({ key, shiftKey: true }, at(1))).toBeNull();
    }
  });
});

describe("treeKeyAction", () => {
  it("Right opens a closed group and Left closes an open one", () => {
    expect(treeKeyAction({ key: "ArrowRight" }, { kind: "group", expanded: false })).toEqual({
      type: "expand",
    });
    expect(treeKeyAction({ key: "ArrowLeft" }, { kind: "group", expanded: true })).toEqual({
      type: "collapse",
    });
  });

  it("leaves a group already in that state to the list keys", () => {
    expect(treeKeyAction({ key: "ArrowRight" }, { kind: "group", expanded: true })).toBeNull();
    expect(treeKeyAction({ key: "ArrowLeft" }, { kind: "group", expanded: false })).toBeNull();
  });

  it("Left on a child goes up to its group; plain items ignore both", () => {
    expect(treeKeyAction({ key: "ArrowLeft" }, { kind: "child" })).toEqual({ type: "parent" });
    expect(treeKeyAction({ key: "ArrowRight" }, { kind: "child" })).toBeNull();
    expect(treeKeyAction({ key: "ArrowLeft" }, { kind: "item" })).toBeNull();
  });

  it.each([...mods, { shiftKey: true }])("ignores modified arrows (%j)", (mod) => {
    expect(
      treeKeyAction({ key: "ArrowRight", ...mod }, { kind: "group", expanded: false })
    ).toBeNull();
  });
});
