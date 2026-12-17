"use client";

// One row of the condition builder: which field it checks, then the inputs
// that field takes. Edits a ConditionDraft (lib/automations/form), so a
// half-typed number never throws; the schema checks it on save and preview.

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { MapPin, Trash2, X } from "lucide-react";
import { KIND_INFO, PRODUCT_KINDS } from "@chanchito/product-model";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SELECT_CLASS } from "@/components/ui/native-select";
import { CategoryPicker } from "@/components/categories/CategoryPicker";
import { CategorySwatch } from "@/components/categories/shared";
import { LocationPicker } from "@/components/transactions/location-picker";
import {
  AUTOMATION_TEXT_MAX_LENGTH,
  CONDITION_FIELDS,
  DESCRIPTION_OPS,
  DIRECTIONS,
  LOCATION_OPS,
  LOCATION_SUBFIELDS,
  NEAR_RADIUS_MAX_M,
  NEAR_RADIUS_MIN_M,
  formatRadius,
  type ConditionField,
} from "@/lib/automations";
import {
  CONDITION_FIELD_LABELS,
  clipText,
  DESCRIPTION_OP_LABELS,
  DIRECTION_LABELS,
  LOCATION_NEAR_LABEL,
  LOCATION_OP_LABELS,
  LOCATION_SUBFIELD_LABELS,
  NEAR_RADIUS_PRESETS,
  parseNumberText,
  WEEKDAY_LABELS,
  emptyConditionDraft,
  type ConditionDraft,
  type FormIssue,
} from "@/lib/automations/form";
import { categoryPath, effectiveColor, type TreeCategory } from "@/lib/category-tree";
import type { LocationPick } from "@/lib/location-search";
import {
  MCC_PATTERN,
  groupSlugOf,
  groupToken,
  merchantCategoryGroupOf,
  rubroSplitNote,
  wholeGroupText,
} from "@/lib/merchant-category";
import { cn } from "@/lib/utils";
import { MultiSelect, type MultiOption, type MultiTree } from "./MultiSelect";
import type { AutomationOptions } from "./shared";

const KIND_OPTIONS: MultiOption[] = PRODUCT_KINDS.map((kind) => ({
  value: kind,
  label: KIND_INFO[kind].labelEs,
}));

const LABEL_CLASS = "mb-1 block text-xs text-muted-foreground";

/** A field's caption: a <label> for an input, else a span the control
 *  names itself by (aria-labelledby). */
function Label({
  htmlFor,
  id,
  children,
}: {
  htmlFor?: string;
  id?: string;
  children: React.ReactNode;
}) {
  return htmlFor ? (
    <label htmlFor={htmlFor} className={LABEL_CLASS}>
      {children}
    </label>
  ) : (
    <span id={id} className={LABEL_CLASS}>
      {children}
    </span>
  );
}

export function ConditionEditor({
  draft,
  onChange,
  onRemove,
  canRemove,
  issues,
  prefix,
  options,
  categories,
}: {
  draft: ConditionDraft;
  onChange: (draft: ConditionDraft) => void;
  onRemove: () => void;
  canRemove: boolean;
  /** This row's issues, paths starting with `prefix`. */
  issues: readonly FormIssue[];
  /** The row's path in the API body, e.g. `conditions[2]`. */
  prefix: string;
  options: AutomationOptions;
  categories: readonly TreeCategory[];
}) {
  const id = useId();
  const invalid = (sub: string) =>
    issues.some((i) => i.path === `${prefix}.${sub}` || i.path.startsWith(`${prefix}.${sub}[`)) ||
    undefined;

  const helpId = `${id}-help`;
  const errorsId = `${id}-errors`;
  const describedBy =
    [draft.field === "amount" ? helpId : null, issues.length > 0 ? errorsId : null]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <div
      role="group"
      aria-label={`Condición: ${CONDITION_FIELD_LABELS[draft.field]}`}
      aria-describedby={describedBy}
      className="rounded-md border p-3"
    >
      {/* items-start: a map under a location condition must not pull the
          field picker and the remove button down to its bottom. */}
      <div className="flex flex-wrap items-start gap-3">
        <div className="w-48">
          <Label htmlFor={`${id}-field`}>Campo</Label>
          <select
            id={`${id}-field`}
            value={draft.field}
            onChange={(e) => {
              const field = e.target.value as ConditionField;
              if (field !== draft.field) onChange(emptyConditionDraft(field));
            }}
            className={SELECT_CLASS}
          >
            {CONDITION_FIELDS.map((field) => (
              <option key={field} value={field}>
                {CONDITION_FIELD_LABELS[field]}
              </option>
            ))}
          </select>
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
          <FieldInputs
            id={id}
            draft={draft}
            onChange={onChange}
            invalid={invalid}
            options={options}
            categories={categories}
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Quitar condición"
          title="Quitar condición"
          // Level with the inputs, below their captions.
          className="mt-5"
          onClick={onRemove}
          disabled={!canRemove}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      {draft.field === "amount" && (
        <p id={helpId} className="mt-2 text-xs text-muted-foreground">
          Los gastos son negativos y los ingresos positivos (ej.: un gasto de $ 999.999 es
          -999.999). Puedes escribir 1.000.000 o 1000000, y decimales con coma. Con
          &quot;valor absoluto&quot; ambos se comparan como positivos. Para un monto exacto
          usa el mismo valor en mínimo y máximo. Solo aplica a transacciones en la moneda
          elegida.
        </p>
      )}
      {issues.length > 0 && (
        <ul id={errorsId} className="mt-2 space-y-0.5 text-sm text-destructive">
          {/* One line per message: a missing point fails on both coordinates. */}
          {[...new Set(issues.map((issue) => issue.message))].map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FieldInputs({
  id,
  draft,
  onChange,
  invalid,
  options,
  categories,
}: {
  id: string;
  draft: ConditionDraft;
  onChange: (draft: ConditionDraft) => void;
  invalid: (sub: string) => true | undefined;
  options: AutomationOptions;
  categories: readonly TreeCategory[];
}) {
  switch (draft.field) {
    case "description":
      return (
        <>
          <div className="w-44">
            <Label htmlFor={`${id}-op`}>Operador</Label>
            <select
              id={`${id}-op`}
              value={draft.op}
              onChange={(e) => onChange({ ...draft, op: e.target.value as typeof draft.op })}
              className={SELECT_CLASS}
            >
              {DESCRIPTION_OPS.map((op) => (
                <option key={op} value={op}>
                  {DESCRIPTION_OP_LABELS[op]}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-48 flex-1">
            <Label htmlFor={`${id}-value`}>Texto (descripción original)</Label>
            <Input
              id={`${id}-value`}
              value={draft.value}
              maxLength={AUTOMATION_TEXT_MAX_LENGTH}
              aria-invalid={invalid("value")}
              onChange={(e) => onChange({ ...draft, value: e.target.value })}
              placeholder="Ej: COMPRA WEB 1234"
            />
          </div>
        </>
      );
    case "amount": {
      const currencies = [...new Set(["CLP", ...options.currencies, draft.currency])].filter(
        Boolean
      );
      return (
        <>
          <div className="w-36">
            <Label htmlFor={`${id}-min`}>Mínimo</Label>
            <Input
              id={`${id}-min`}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={draft.min}
              aria-invalid={invalid("min")}
              onChange={(e) => onChange({ ...draft, min: e.target.value })}
              placeholder="Ej: -2.500.000"
            />
          </div>
          <div className="w-36">
            <Label htmlFor={`${id}-max`}>Máximo</Label>
            <Input
              id={`${id}-max`}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={draft.max}
              aria-invalid={invalid("max")}
              onChange={(e) => onChange({ ...draft, max: e.target.value })}
              placeholder="Ej: -1.000.000"
            />
          </div>
          <div className="w-28">
            <Label htmlFor={`${id}-currency`}>Moneda</Label>
            <select
              id={`${id}-currency`}
              value={draft.currency}
              aria-invalid={invalid("currency")}
              onChange={(e) => onChange({ ...draft, currency: e.target.value })}
              className={SELECT_CLASS}
            >
              {currencies.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </div>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.abs}
              onChange={(e) => onChange({ ...draft, abs: e.target.checked })}
              className="size-4"
            />
            Valor absoluto
          </label>
        </>
      );
    }
    case "direction":
      return (
        <div className="w-44">
          <Label htmlFor={`${id}-direction`}>Es un</Label>
          <select
            id={`${id}-direction`}
            value={draft.value}
            onChange={(e) => onChange({ ...draft, value: e.target.value as typeof draft.value })}
            className={SELECT_CLASS}
          >
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {DIRECTION_LABELS[d]}
              </option>
            ))}
          </select>
        </div>
      );
    case "currency":
      return (
        <ListField label="Monedas">
          <MultiSelect
            aria-label="Monedas"
            options={[...new Set(["CLP", ...options.currencies])].map((c) => ({
              value: c,
              label: c,
            }))}
            value={draft.values}
            invalid={invalid("values")}
            onChange={(values) => onChange({ ...draft, values })}
          />
        </ListField>
      );
    case "product":
      return (
        <ListField label="Productos">
          <MultiSelect
            aria-label="Productos"
            options={options.products.map((p) => ({
              value: p.id,
              label: p.name,
              group: p.institutionName,
              hint: p.isActive ? p.currency : `${p.currency} · retirado`,
            }))}
            value={draft.values}
            invalid={invalid("values")}
            onChange={(values) => onChange({ ...draft, values })}
          />
        </ListField>
      );
    case "institution":
      return (
        <ListField label="Instituciones">
          <MultiSelect
            aria-label="Instituciones"
            options={options.institutions.map((i) => ({ value: i.slug, label: i.name }))}
            value={draft.values}
            invalid={invalid("values")}
            onChange={(values) => onChange({ ...draft, values })}
          />
        </ListField>
      );
    case "product_kind":
      return (
        <ListField label="Tipos de producto">
          <MultiSelect
            aria-label="Tipos de producto"
            options={KIND_OPTIONS}
            value={draft.values}
            invalid={invalid("values")}
            onChange={(values) => onChange({ ...draft, values })}
          />
        </ListField>
      );
    case "date_range":
      return (
        <>
          <div className="w-44">
            <Label htmlFor={`${id}-from`}>Desde</Label>
            <Input
              id={`${id}-from`}
              type="date"
              value={draft.from}
              aria-invalid={invalid("from")}
              onChange={(e) => onChange({ ...draft, from: e.target.value })}
            />
          </div>
          <div className="w-44">
            <Label htmlFor={`${id}-to`}>Hasta</Label>
            <Input
              id={`${id}-to`}
              type="date"
              value={draft.to}
              aria-invalid={invalid("to")}
              onChange={(e) => onChange({ ...draft, to: e.target.value })}
            />
          </div>
        </>
      );
    case "day_of_month":
      return (
        <>
          <div className="w-28">
            <Label htmlFor={`${id}-from`}>Desde el día</Label>
            <Input
              id={`${id}-from`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={draft.from}
              aria-invalid={invalid("from")}
              onChange={(e) => onChange({ ...draft, from: e.target.value })}
            />
          </div>
          <div className="w-28">
            <Label htmlFor={`${id}-to`}>Hasta el día</Label>
            <Input
              id={`${id}-to`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={draft.to}
              aria-invalid={invalid("to")}
              onChange={(e) => onChange({ ...draft, to: e.target.value })}
            />
          </div>
        </>
      );
    case "weekday":
      return (
        <div>
          <Label id={`${id}-days`}>Días</Label>
          <div
            role="group"
            aria-labelledby={`${id}-days`}
            className={cn(
              "flex flex-wrap gap-1",
              invalid("values") && "rounded-md ring-1 ring-destructive"
            )}
          >
            {WEEKDAY_LABELS.map((label, i) => {
              const day = i + 1;
              const on = draft.values.includes(day);
              return (
                <Button
                  key={label}
                  type="button"
                  size="sm"
                  variant={on ? "default" : "outline"}
                  aria-pressed={on}
                  onClick={() =>
                    onChange({
                      ...draft,
                      values: on
                        ? draft.values.filter((d) => d !== day)
                        : [...draft.values, day].sort((a, b) => a - b),
                    })
                  }
                >
                  {label}
                </Button>
              );
            })}
          </div>
        </div>
      );
    case "location":
      return (
        <LocationCondition id={id} draft={draft} onChange={onChange} invalid={invalid} options={options} />
      );
    case "merchant_category_code":
      return (
        <MerchantCategoryCondition
          id={id}
          draft={draft}
          onChange={onChange}
          invalid={invalid("values")}
          options={options}
        />
      );
    case "category":
      return (
        <CategoryCondition
          id={id}
          draft={draft}
          onChange={onChange}
          invalid={invalid("values")}
          categories={categories}
        />
      );
  }
}

type LocationDraft = Extract<ConditionDraft, { field: "location" }>;

/** What a picked place fills a text condition with, per subfield. */
const SEARCH_FILLS: Record<LocationDraft["subfield"], string> = {
  country: "Elige un lugar o haz clic en el mapa para completar el texto con su país.",
  city: "Elige un lugar o haz clic en el mapa para completar el texto con su ciudad.",
  // A map click only finds a city and a country, never a place name.
  name: "Elige un lugar en la búsqueda para completar el texto con su nombre.",
};

/**
 * A location condition: a text test on País/Ciudad/Lugar, whose value the
 * place search (or a map click) can fill, or "Cerca de": a pin plus a radius
 * on the shared map picker.
 */
function LocationCondition({
  id,
  draft,
  onChange,
  invalid,
  options,
}: {
  id: string;
  draft: LocationDraft;
  onChange: (draft: ConditionDraft) => void;
  invalid: (sub: string) => true | undefined;
  options: AutomationOptions;
}) {
  const near = draft.kind === "near";
  const [searchOpen, setSearchOpen] = useState(false);
  // The value was typed since the last pick: a late city/country lookup for
  // that pick must not overwrite it.
  const typedRef = useRef(false);
  // The latest draft: a city/country lookup resolves after later edits (the
  // pin it belongs to among them), which a render-time copy would undo.
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const pin =
    draft.latitude !== null && draft.longitude !== null
      ? { latitude: draft.latitude, longitude: draft.longitude }
      : null;
  const radius = parseNumberText(draft.radius, { integer: true });
  const radiusM =
    typeof radius === "number" && radius >= NEAR_RADIUS_MIN_M && radius <= NEAR_RADIUS_MAX_M
      ? radius
      : null;
  const suggestions =
    draft.subfield === "country"
      ? options.locations.countries
      : draft.subfield === "city"
        ? options.locations.cities
        : [];

  const onPick = (pick: LocationPick, source?: "reverse") => {
    const current = draftRef.current;
    const next: LocationDraft = { ...current };
    if (pick.latitude !== undefined && pick.longitude !== undefined) {
      next.latitude = pick.latitude;
      next.longitude = pick.longitude;
      // A bare pin is no longer the named place it may have been.
      if (pick.name === undefined) next.label = "";
    }
    if (pick.name !== undefined) next.label = clipText(pick.name);
    if (current.kind !== "near" && !(source === "reverse" && typedRef.current)) {
      const text = pick[current.subfield];
      if (text !== undefined && text !== null) next.value = clipText(text);
    }
    if (source !== "reverse") typedRef.current = false;
    // A city/country lookup in near mode changes nothing: no update, so a
    // late one cannot race the rest of the form.
    const keys = Object.keys(next) as (keyof LocationDraft)[];
    if (keys.every((key) => next[key] === current[key])) return;
    draftRef.current = next;
    onChange(next);
  };
  const picker = (
    <LocationPicker
      value={pin}
      radiusM={near ? radiusM : null}
      onPick={onPick}
      onClear={() => {
        const current = draftRef.current;
        // The name belonged to the pin (near); a text condition has none to keep.
        const next = {
          ...current,
          latitude: null,
          longitude: null,
          ...(current.kind === "near" ? { label: "" } : {}),
        };
        draftRef.current = next;
        onChange(next);
      }}
    />
  );

  return (
    <>
      <div className="w-44">
        <Label htmlFor={`${id}-subfield`}>Dato</Label>
        <select
          id={`${id}-subfield`}
          value={near ? "near" : draft.subfield}
          onChange={(e) => {
            const choice = e.target.value;
            if (choice === "near") {
              onChange({ ...draft, kind: "near" });
            } else {
              onChange({
                ...draft,
                subfield: choice as LocationDraft["subfield"],
                kind: "text",
              });
            }
          }}
          className={SELECT_CLASS}
        >
          {LOCATION_SUBFIELDS.map((s) => (
            <option key={s} value={s}>
              {LOCATION_SUBFIELD_LABELS[s]}
            </option>
          ))}
          <option value="near">{LOCATION_NEAR_LABEL}</option>
        </select>
      </div>
      {near ? (
        <>
          <div className="w-32">
            <Label htmlFor={`${id}-radius`}>Radio (metros)</Label>
            <Input
              id={`${id}-radius`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={draft.radius}
              aria-invalid={invalid("radius_m")}
              aria-describedby={`${id}-radius-help`}
              onChange={(e) => onChange({ ...draft, radius: e.target.value })}
            />
          </div>
          <div className="min-w-40 flex-1">
            <Label htmlFor={`${id}-label`}>Nombre del lugar (opcional)</Label>
            <Input
              id={`${id}-label`}
              value={draft.label}
              maxLength={AUTOMATION_TEXT_MAX_LENGTH}
              aria-invalid={invalid("label")}
              placeholder="Ej: Tienda de ejemplo"
              onChange={(e) => onChange({ ...draft, label: e.target.value })}
            />
          </div>
          <div className="w-full space-y-2">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Radios sugeridos">
              {NEAR_RADIUS_PRESETS.map((meters) => (
                <Button
                  key={meters}
                  type="button"
                  size="xs"
                  variant={radiusM === meters ? "default" : "outline"}
                  aria-pressed={radiusM === meters}
                  onClick={() => onChange({ ...draft, radius: String(meters) })}
                >
                  {formatRadius(meters)}
                </Button>
              ))}
            </div>
            <p id={`${id}-radius-help`} className="text-xs text-muted-foreground">
              Coincide con transacciones cuyas coordenadas están a menos del radio (entre{" "}
              {formatRadius(NEAR_RADIUS_MIN_M)} y {formatRadius(NEAR_RADIUS_MAX_M)}) del pin. Las
              transacciones sin coordenadas nunca coinciden.
            </p>
            <div
              className={cn(
                (invalid("latitude") || invalid("longitude")) && "rounded-md ring-1 ring-destructive"
              )}
            >
              {picker}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="w-40">
            <Label htmlFor={`${id}-op`}>Operador</Label>
            <select
              id={`${id}-op`}
              value={draft.op}
              onChange={(e) => onChange({ ...draft, op: e.target.value as typeof draft.op })}
              className={SELECT_CLASS}
            >
              {LOCATION_OPS.map((op) => (
                <option key={op} value={op}>
                  {LOCATION_OP_LABELS[op]}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-40 flex-1">
            <Label htmlFor={`${id}-value`}>Texto</Label>
            <Input
              id={`${id}-value`}
              value={draft.value}
              maxLength={AUTOMATION_TEXT_MAX_LENGTH}
              list={suggestions.length > 0 ? `${id}-suggestions` : undefined}
              aria-invalid={invalid("value")}
              onChange={(e) => {
                typedRef.current = true;
                onChange({ ...draft, value: e.target.value });
              }}
            />
            {suggestions.length > 0 && (
              <datalist id={`${id}-suggestions`}>
                {suggestions.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9"
            aria-expanded={searchOpen}
            aria-controls={`${id}-search`}
            onClick={() => setSearchOpen((open) => !open)}
          >
            <MapPin className="h-4 w-4" />
            {searchOpen ? "Ocultar mapa" : "Buscar lugar"}
          </Button>
          {searchOpen && (
            <div id={`${id}-search`} className="w-full space-y-1">
              <p className="text-xs text-muted-foreground">
                {SEARCH_FILLS[draft.subfield]}
              </p>
              {picker}
            </div>
          )}
        </>
      )}
    </>
  );
}

function ListField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-56 flex-1">
      <span aria-hidden className={LABEL_CLASS}>
        {label}
      </span>
      {children}
    </div>
  );
}

/**
 * A rubro condition: a tree multi-select of the rubro groups and their
 * labelled codes ("5812 · Restaurantes"), where a whole group is stored as
 * its token, plus a box to add a 4-digit code the list lacks.
 */
function MerchantCategoryCondition({
  id,
  draft,
  onChange,
  invalid,
  options,
}: {
  id: string;
  draft: Extract<ConditionDraft, { field: "merchant_category_code" }>;
  onChange: (draft: ConditionDraft) => void;
  invalid: true | undefined;
  options: AutomationOptions;
}) {
  const [code, setCode] = useState("");
  const { merchantCategories, merchantCategoryGroups } = options;
  const groupOf = useMemo(
    () => new Map(merchantCategories.map((m) => [m.code, m.groupSlug])),
    [merchantCategories]
  );
  const tree = useMemo(
    (): MultiTree => ({
      groups: merchantCategoryGroups.map((g) => ({
        value: groupToken(g.slug),
        label: g.name,
        chip: wholeGroupText(g.name),
        // Hand codes the group reaches through a fallback (viajes, otros).
        covers: (v) => merchantCategoryGroupOf(v, groupOf) === g.slug,
      })),
      splitNote: (g) => rubroSplitNote(groupSlugOf(g.value) ?? "", g.label),
    }),
    [merchantCategoryGroups, groupOf]
  );
  const choices = useMemo((): MultiOption[] => {
    const names = new Map(merchantCategoryGroups.map((g) => [g.slug, g.name]));
    const rank = new Map(merchantCategoryGroups.map((g, i) => [g.slug, i]));
    const byGroup = [...merchantCategories].sort(
      (a, b) =>
        (rank.get(a.groupSlug) ?? rank.size) - (rank.get(b.groupSlug) ?? rank.size) ||
        a.code.localeCompare(b.code)
    );
    return byGroup.map((m) => ({
      value: m.code,
      label: `${m.code} · ${m.label}`,
      group: names.get(m.groupSlug),
    }));
  }, [merchantCategories, merchantCategoryGroups]);
  // Codes added by hand stay listed (as their digits) so they can be unticked.
  const handCodes: MultiOption[] = draft.values
    .filter((v) => groupSlugOf(v) === null && !groupOf.has(v))
    .map((v) => ({ value: v, label: v }));
  const trimmed = code.trim();
  const valid = MCC_PATTERN.test(trimmed);
  const add = () => {
    if (!valid) return;
    // A code a picked group already covers adds nothing.
    const group = merchantCategoryGroupOf(trimmed, groupOf);
    const covered = group !== null && draft.values.includes(groupToken(group));
    if (!covered && !draft.values.includes(trimmed)) {
      onChange({ ...draft, values: [...draft.values, trimmed] });
    }
    setCode("");
  };
  return (
    <>
      <ListField label="Rubros">
        <MultiSelect
          aria-label="Rubros del comercio"
          options={handCodes.length > 0 ? [...handCodes, ...choices] : choices}
          tree={tree}
          value={draft.values}
          invalid={invalid}
          onChange={(values) => onChange({ ...draft, values })}
        />
      </ListField>
      <div className="w-28">
        <Label htmlFor={`${id}-mcc`}>Otro código</Label>
        <Input
          id={`${id}-mcc`}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          maxLength={4}
          value={code}
          placeholder="Ej: 5999"
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
      </div>
      <Button type="button" variant="outline" size="sm" className="h-9" disabled={!valid} onClick={add}>
        Agregar
      </Button>
      <p className="w-full text-xs text-muted-foreground">
        El rubro es el código MCC que la red de la tarjeta asigna al comercio o, si no informó uno,
        el que asignaste a mano. Un grupo completo incluye también los códigos que se le agreguen
        más adelante, en las transacciones nuevas y al reaplicar; las ya guardadas no cambian
        solas. Las transacciones sin rubro nunca coinciden.
      </p>
    </>
  );
}

function CategoryCondition({
  id,
  draft,
  onChange,
  invalid,
  categories,
}: {
  id: string;
  draft: Extract<ConditionDraft, { field: "category" }>;
  onChange: (draft: ConditionDraft) => void;
  invalid: true | undefined;
  categories: readonly TreeCategory[];
}) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return (
    <>
      <div className="w-44">
        <Label htmlFor={`${id}-op`}>Condición</Label>
        <select
          id={`${id}-op`}
          value={draft.op}
          onChange={(e) =>
            onChange({ ...draft, op: e.target.value as typeof draft.op })
          }
          className={SELECT_CLASS}
        >
          <option value="is_empty">está vacía</option>
          <option value="in">es una de</option>
        </select>
      </div>
      {draft.op === "in" && (
        <div className="min-w-56 flex-1 space-y-2">
          <span aria-hidden className={LABEL_CLASS}>
            Categorías
          </span>
          {draft.values.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {draft.values.map((categoryId) => {
                const category = byId.get(categoryId);
                return (
                  <span
                    key={categoryId}
                    className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
                  >
                    {category && <CategorySwatch color={effectiveColor(category, byId)} />}
                    {category ? categoryPath(category, byId) : "Desconocida"}
                    <button
                      type="button"
                      aria-label="Quitar categoría"
                      className="opacity-60 hover:opacity-100"
                      onClick={() =>
                        onChange({
                          ...draft,
                          values: draft.values.filter((v) => v !== categoryId),
                        })
                      }
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          <CategoryPicker
            categories={categories}
            value=""
            placeholder="Agregar categoría"
            aria-label="Agregar categoría a la condición"
            className={cn(invalid && "border-destructive")}
            onChange={(categoryId) => {
              if (categoryId && !draft.values.includes(categoryId)) {
                onChange({ ...draft, values: [...draft.values, categoryId] });
              }
            }}
          />
        </div>
      )}
    </>
  );
}
