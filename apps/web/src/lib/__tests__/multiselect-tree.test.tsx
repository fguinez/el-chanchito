// @vitest-environment jsdom
import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  MultiSelect,
  type MultiOption,
  type MultiTree,
} from "@/components/automations/MultiSelect";

// The MultiSelect tree mode as the rubro condition uses it: selectable,
// collapsible groups, a whole group as one value and one chip. The taxonomy
// here is a synthetic subset.

const GROUPS = [
  { value: "group:restaurantes", label: "Restaurantes y delivery", chip: "Restaurantes y delivery (todo el grupo)" },
  { value: "group:combustibles", label: "Combustibles", chip: "Combustibles (todo el grupo)" },
];
const TREE: MultiTree = {
  groups: GROUPS,
  splitNote: (g) => `Ya no es todo el grupo ${g.label}`,
};
const OPTIONS: MultiOption[] = [
  { value: "5811", label: "5811 · Banquetería", group: "Restaurantes y delivery" },
  { value: "5812", label: "5812 · Restaurantes", group: "Restaurantes y delivery" },
  { value: "5813", label: "5813 · Bares y discotecas", group: "Restaurantes y delivery" },
  { value: "5814", label: "5814 · Comida rápida", group: "Restaurantes y delivery" },
  { value: "5172", label: "5172 · Petróleo y derivados", group: "Combustibles" },
  { value: "5541", label: "5541 · Estaciones de servicio", group: "Combustibles" },
  { value: "5542", label: "5542 · Combustible autoservicio", group: "Combustibles" },
  { value: "5983", label: "5983 · Parafina y gas", group: "Combustibles" },
];

beforeAll(() => {
  // jsdom lacks what Radix's popper and the list's scrolling call.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
});

function Picker({
  initial = [],
  onChange,
  tree = TREE,
}: {
  initial?: string[];
  onChange?: (values: string[]) => void;
  tree?: MultiTree;
}) {
  const [value, setValue] = useState(initial);
  return (
    <MultiSelect
      aria-label="Rubros"
      options={OPTIONS}
      tree={tree}
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

function open(props: Parameters<typeof Picker>[0] = {}) {
  const onChange = vi.fn();
  render(<Picker onChange={onChange} {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Rubros" }));
  return onChange;
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const group = (name: string) => within(screen.getByRole("group", { name }));

describe("MultiSelect tree mode", () => {
  it("shows groups collapsed until their chevron opens them", () => {
    open();

    expect(box("Restaurantes y delivery 4")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "5812 · Restaurantes" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Mostrar Restaurantes y delivery" }));

    expect(box("5812 · Restaurantes")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "5541 · Estaciones de servicio" })).toBeNull();
  });

  it("opens and closes a group with Right and Left", () => {
    open();
    const restaurants = box("Restaurantes y delivery 4");

    fireEvent.keyDown(restaurants, { key: "ArrowRight" });
    const code = box("5813 · Bares y discotecas");
    fireEvent.keyDown(code, { key: "ArrowLeft" });

    expect(document.activeElement).toBe(restaurants);
    fireEvent.keyDown(restaurants, { key: "ArrowLeft" });
    expect(screen.queryByRole("checkbox", { name: "5813 · Bares y discotecas" })).toBeNull();
  });

  it("checking a group stores its token alone and shows its codes checked", () => {
    const onChange = open({ initial: ["5999", "5812"] });

    fireEvent.click(box("Restaurantes y delivery 4"));
    fireEvent.click(screen.getByRole("button", { name: "Mostrar Restaurantes y delivery" }));

    expect(onChange).toHaveBeenLastCalledWith(["5999", "group:restaurantes"]);
    for (const code of ["5811 · Banquetería", "5812 · Restaurantes", "5813 · Bares y discotecas"]) {
      expect((box(code) as HTMLInputElement).checked).toBe(true);
    }
  });

  it("marks a group with some codes picked as mixed", () => {
    open({ initial: ["5812"] });

    const restaurants = box("Restaurantes y delivery 4") as HTMLInputElement;
    const fuel = box("Combustibles 4") as HTMLInputElement;

    expect(restaurants.getAttribute("aria-checked")).toBe("mixed");
    expect(restaurants.indeterminate).toBe(true);
    expect(restaurants.checked).toBe(false);
    expect(fuel.getAttribute("aria-checked")).toBeNull();
    expect(fuel.indeterminate).toBe(false);
  });

  it("unticking one code of a whole group keeps the rest as codes and says so", () => {
    const onChange = open({ initial: ["group:restaurantes"] });
    fireEvent.click(screen.getByRole("button", { name: "Mostrar Restaurantes y delivery" }));

    fireEvent.click(box("5813 · Bares y discotecas"));

    expect(onChange).toHaveBeenLastCalledWith(["5811", "5812", "5814"]);
    expect(screen.getAllByText("Ya no es todo el grupo Restaurantes y delivery").length).toBeGreaterThan(0);
    expect(box("Restaurantes y delivery 4").getAttribute("aria-checked")).toBe("mixed");
  });

  it("search matches a code, a label or a group name and shows hits under their group", () => {
    open();
    const search = screen.getByRole("textbox", { name: "Buscar opciones" });

    fireEvent.change(search, { target: { value: "5541" } });
    expect(group("Combustibles").getByRole("checkbox", { name: "5541 · Estaciones de servicio" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "5542 · Combustible autoservicio" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Restaurantes y delivery" })).toBeNull();

    fireEvent.change(search, { target: { value: "comida rapida" } });
    expect(group("Restaurantes y delivery").getByRole("checkbox", { name: "5814 · Comida rápida" })).toBeTruthy();

    fireEvent.change(search, { target: { value: "combustibles" } });
    expect(group("Combustibles").getAllByRole("checkbox")).toHaveLength(5);
  });

  it("Enter in the search picks a group its name hits, else the first code", () => {
    const onChange = open();
    const search = screen.getByRole("textbox", { name: "Buscar opciones" });

    fireEvent.change(search, { target: { value: "combustibles" } });
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.change(search, { target: { value: "5813" } });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onChange.mock.calls).toEqual([[["group:combustibles"]], [["group:combustibles", "5813"]]]);
  });

  it("shows a whole group as one chip next to single codes", () => {
    render(<Picker initial={["group:combustibles", "5812"]} />);

    expect(screen.getByRole("button", { name: "Quitar Combustibles (todo el grupo)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Quitar 5812 · Restaurantes" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Quitar / })).toHaveLength(2);
  });

  it("removing a group chip drops the token", () => {
    const onChange = vi.fn();
    render(<Picker initial={["group:combustibles", "5812"]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Quitar Combustibles (todo el grupo)" }));

    expect(onChange).toHaveBeenLastCalledWith(["5812"]);
  });
});

describe("MultiSelect without tree", () => {
  it("keeps group headings as plain, unselectable text", () => {
    const onChange = vi.fn();
    render(
      <MultiSelect aria-label="Rubros" options={OPTIONS} value={[]} onChange={onChange} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Rubros" }));

    fireEvent.click(box("5541 · Estaciones de servicio"));

    expect(screen.getByText("Combustibles").tagName).toBe("P");
    expect(screen.getAllByRole("checkbox")).toHaveLength(OPTIONS.length);
    expect(onChange).toHaveBeenCalledWith(["5541"]);
  });
});
