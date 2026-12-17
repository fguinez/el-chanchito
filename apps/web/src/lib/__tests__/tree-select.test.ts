import { describe, expect, it } from "vitest";
import { groupState, toggleChild, toggleGroup } from "@/components/automations/tree-select";

// Synthetic group "g:a" with children 1..3, plus a loose value "x".
const GROUP = "g:a";
const CHILDREN = ["1", "2", "3"];

describe("groupState", () => {
  it.each<[string[], string]>([
    [[GROUP], "checked"],
    [["2"], "mixed"],
    [["1", "2", "3"], "mixed"],
    [["x"], "unchecked"],
  ])("%j reads as %s", (value, state) => {
    expect(groupState(value, GROUP, CHILDREN)).toBe(state);
  });
});

describe("toggleGroup", () => {
  it("picks the group in place of its children, keeping other values", () => {
    expect(toggleGroup(["x", "2", "3"], GROUP, CHILDREN)).toEqual(["x", GROUP]);
  });

  it("also drops values the group covers beyond its children", () => {
    expect(toggleGroup(["x", "9", "2"], GROUP, CHILDREN, (v) => v === "9")).toEqual(["x", GROUP]);
  });

  it("unchecks a picked group", () => {
    expect(toggleGroup(["x", GROUP], GROUP, CHILDREN)).toEqual(["x"]);
  });
});

describe("toggleChild", () => {
  it("splits a picked group into its other children where it stood", () => {
    const result = toggleChild(["x", GROUP, "y"], GROUP, CHILDREN, "2");

    expect(result).toEqual({ values: ["x", "1", "3", "y"], split: true });
  });

  it("drops the unticked child when it is also stored beside the token", () => {
    const result = toggleChild([GROUP, "2"], GROUP, CHILDREN, "2");

    expect(result).toEqual({ values: ["1", "3"], split: true });
  });

  it("toggles a child of an unpicked group on its own", () => {
    expect(toggleChild(["x"], GROUP, CHILDREN, "2")).toEqual({ values: ["x", "2"], split: false });
    expect(toggleChild(["x", "2"], GROUP, CHILDREN, "2")).toEqual({ values: ["x"], split: false });
  });

  it("keeps every child picked one by one as children", () => {
    const result = toggleChild(["1", "2"], GROUP, CHILDREN, "3");

    expect(result).toEqual({ values: ["1", "2", "3"], split: false });
  });
});
