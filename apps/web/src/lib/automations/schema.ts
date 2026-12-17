// Zod schemas and types of an automation (V052): its conditions, its actions
// and the API bodies built on them. Pure (no db, no next imports) so the UI
// builder and the routes share one definition. The SQL CHECK
// automation_definition_is_valid is the backstop; these schemas mirror it so a
// bad definition answers a 400 naming its field instead of a CHECK 500.

import { z } from "zod";
import { PRODUCT_KINDS } from "@chanchito/product-model";
import { AUTOMATION_MATCH_MODES, AUTOMATION_PRESETS } from "@/lib/db/schema";
import { searchQuerySchema } from "@/lib/api/schemas";
import {
  MCC_GROUP_TOKEN_PATTERN,
  MCC_PATTERN,
  merchantCategoryCodeSchema as merchantCategoryCode,
} from "@/lib/merchant-category";

export { AUTOMATION_MATCH_MODES, AUTOMATION_PRESETS } from "@/lib/db/schema";
export type { AutomationMatchMode, AutomationPreset } from "@/lib/db/schema";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const AUTOMATION_NAME_MAX_LENGTH = 200;
/** A text condition's value or a text action (description, note). */
export const AUTOMATION_TEXT_MAX_LENGTH = 500;
export const AUTOMATION_PRIORITY_MIN = -1_000_000;
export const AUTOMATION_PRIORITY_MAX = 1_000_000;
export const AUTOMATION_CONDITIONS_MAX = 50;
/** Items of a list condition (products, currencies, ...). */
export const AUTOMATION_LIST_MAX = 200;
export const CURRENCY_MAX_LENGTH = 12;
/** Amount bounds stay where `n * 100` is an exact integer, as moneyAmount. */
export const AMOUNT_BOUND_LIMIT = 1e13;
export const PREVIEW_LIMIT_DEFAULT = 20;
export const PREVIEW_LIMIT_MAX = 100;

export const DESCRIPTION_OPS = [
  "exact",
  "contains",
  "starts_with",
  "not_contains",
] as const;
export type DescriptionOp = (typeof DESCRIPTION_OPS)[number];

export const LOCATION_SUBFIELDS = ["country", "city", "name"] as const;
export type LocationSubfield = (typeof LOCATION_SUBFIELDS)[number];
export const LOCATION_OPS = ["exact", "contains"] as const;
export type LocationOp = (typeof LOCATION_OPS)[number];

/** A "near" location condition's radius in metres (V053's CHECK bounds). */
export const NEAR_RADIUS_MIN_M = 50;
export const NEAR_RADIUS_MAX_M = 50_000;
export const NEAR_RADIUS_DEFAULT_M = 500;
/** Decimals the transaction coordinates keep (NUMERIC(9, 6), V025). */
const COORDINATE_DECIMALS = 6;

export const DIRECTIONS = ["expense", "income"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const CONDITION_FIELDS = [
  "description",
  "amount",
  "direction",
  "currency",
  "product",
  "institution",
  "product_kind",
  "date_range",
  "day_of_month",
  "weekday",
  "location",
  "merchant_category_code",
  "category",
] as const;
export type ConditionField = (typeof CONDITION_FIELDS)[number];

export const ACTION_KEYS = [
  "set_category",
  "set_description",
  "set_note",
  "mark_internal_transfer",
  "set_location",
  "set_merchant_category",
] as const;
export type ActionKey = (typeof ACTION_KEYS)[number];

/** Why an action would not change a row (automation_action_outcomes, V052;
 *  source_code and unknown_merchant_category since V060). */
export const BLOCK_REASONS = [
  "no_match",
  "same_value",
  "overridden_by_custom_description",
  "outranked",
  "manual",
  "not_empty",
  "missing_category",
  "source_code",
  "unknown_merchant_category",
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Strip leading and trailing spaces only, as PostgreSQL's btrim() does: the
 *  matching compares with btrim(), so a JS trim() that also strips tabs or
 *  NBSPs would store a value its own description no longer matches. */
export function trimSpaces(raw: string): string {
  return raw.replace(/^ +| +$/g, "");
}

const uuid = z
  .guid({ error: "Expected a uuid" })
  .transform((id) => id.toLowerCase());

/** Non-blank text, trimmed of spaces as btrim() would. */
const text = z
  .string()
  .transform(trimSpaces)
  .pipe(
    z
      .string()
      .min(1, { error: "Must not be blank" })
      .max(AUTOMATION_TEXT_MAX_LENGTH, {
        error: `Must be at most ${AUTOMATION_TEXT_MAX_LENGTH} characters`,
      })
  );

const currencyCode = z
  .string()
  .trim()
  .toUpperCase()
  .min(1, { error: "Must not be blank" })
  .max(CURRENCY_MAX_LENGTH);

/** An amount bound in the condition's currency, two decimals at most. */
const amountBound = z
  .number()
  .transform((n) => Math.round(n * 100) / 100)
  .pipe(z.number().min(-AMOUNT_BOUND_LIMIT).max(AMOUNT_BOUND_LIMIT));

/** The earliest date a condition takes: V052's CHECK round-trips dates
 *  through to_date/to_char, which mangles years below 1000 (year 0000 does
 *  not exist at all), so a lower floor would pass here and fail the CHECK. */
export const DATE_CONDITION_MIN = "1000-01-01";
const isoDate = z.iso
  .date({ error: "Expected a YYYY-MM-DD date" })
  .refine((d) => d >= DATE_CONDITION_MIN, {
    error: `Must be on or after ${DATE_CONDITION_MIN}`,
  });
const dayOfMonth = z.int().min(1).max(31);

/** A rubro condition value: a code or a "group:<slug>" token (V059). Whether
 *  the group exists is checked against the database (checkReferences). */
const merchantCategoryValue = z
  .string()
  .trim()
  .refine((v) => MCC_PATTERN.test(v) || MCC_GROUP_TOKEN_PATTERN.test(v), {
    error: "Expected a 4-digit merchant category code or a rubro group",
  });

/** A WGS84 coordinate within ±`bound` degrees, rounded as the columns store it. */
function coordinate(bound: number) {
  const scale = 10 ** COORDINATE_DECIMALS;
  return z
    .number({ error: "Expected a coordinate" })
    .min(-bound)
    .max(bound)
    .transform((n) => Math.round(n * scale) / scale);
}
const latitude = coordinate(90);
const longitude = coordinate(180);

/** An optional value; null reads as absent so the stored JSON stays clean. */
function optional<T extends z.ZodType>(schema: T) {
  return schema
    .nullish()
    .transform((v) => v ?? undefined)
    .optional();
}

/** A non-empty list, duplicates dropped. */
function list<T extends z.ZodType>(item: T) {
  return z
    .array(item)
    .min(1, { error: "Must list at least one value" })
    .max(AUTOMATION_LIST_MAX)
    .transform((values) => [...new Set(values)] as z.output<T>[]);
}

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

export const descriptionConditionSchema = z.object({
  field: z.literal("description"),
  op: z.enum(DESCRIPTION_OPS),
  value: text,
});

export const amountConditionSchema = z
  .object({
    field: z.literal("amount"),
    min: optional(amountBound),
    max: optional(amountBound),
    /** The bound only applies to rows in this currency (V036 semantics). */
    currency: currencyCode,
    /** Compare on the absolute value, so expenses read as positive. */
    abs: optional(z.boolean()),
  })
  .check((ctx) => {
    const { min, max } = ctx.value;
    if (min === undefined && max === undefined) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["min"],
        message: "Set a minimum, a maximum or both",
      });
    } else if (min !== undefined && max !== undefined && min > max) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["max"],
        message: "Must be greater than or equal to min",
      });
    }
  });

export const directionConditionSchema = z.object({
  field: z.literal("direction"),
  value: z.enum(DIRECTIONS),
});

export const currencyConditionSchema = z.object({
  field: z.literal("currency"),
  values: list(currencyCode),
});

export const productConditionSchema = z.object({
  field: z.literal("product"),
  values: list(uuid),
});

export const institutionConditionSchema = z.object({
  field: z.literal("institution"),
  /** Institution slugs. */
  values: list(text),
});

export const productKindConditionSchema = z.object({
  field: z.literal("product_kind"),
  values: list(z.enum(PRODUCT_KINDS)),
});

export const dateRangeConditionSchema = z
  .object({
    field: z.literal("date_range"),
    from: optional(isoDate),
    to: optional(isoDate),
  })
  .check((ctx) => {
    const { from, to } = ctx.value;
    if (from === undefined && to === undefined) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["from"],
        message: "Set a start date, an end date or both",
      });
    } else if (from !== undefined && to !== undefined && from > to) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["to"],
        message: "Must be on or after from",
      });
    }
  });

export const dayOfMonthConditionSchema = z
  .object({
    field: z.literal("day_of_month"),
    from: optional(dayOfMonth),
    to: optional(dayOfMonth),
  })
  .check((ctx) => {
    const { from, to } = ctx.value;
    if (from === undefined && to === undefined) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["from"],
        message: "Set a first day, a last day or both",
      });
    } else if (from !== undefined && to !== undefined && from > to) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        path: ["to"],
        message: "Must be greater than or equal to from",
      });
    }
  });

export const weekdayConditionSchema = z.object({
  field: z.literal("weekday"),
  /** ISO weekdays: 1 = Monday ... 7 = Sunday. */
  values: list(z.int().min(1).max(7)),
});

/** A text test on one location part (country, city or place name). */
export const locationTextConditionSchema = z.object({
  field: z.literal("location"),
  subfield: z.enum(LOCATION_SUBFIELDS),
  op: z.enum(LOCATION_OPS),
  value: text,
});

/** Within `radius_m` metres of a point (V053); rows without coordinates
 *  never match. `label` names the picked place for display only. */
export const locationNearConditionSchema = z.object({
  field: z.literal("location"),
  op: z.literal("near"),
  latitude,
  longitude,
  radius_m: z.int().min(NEAR_RADIUS_MIN_M).max(NEAR_RADIUS_MAX_M),
  label: optional(text),
});

export const locationConditionSchema = z.discriminatedUnion("op", [
  locationTextConditionSchema,
  locationNearConditionSchema,
]);

/** The row's effective rubro (the source's code, else the assigned one), or
 *  its rubro group as "group:<slug>", is one of `values` (V055, V059, V060);
 *  a row with neither code never matches. */
export const merchantCategoryCodeConditionSchema = z.object({
  field: z.literal("merchant_category_code"),
  values: list(merchantCategoryValue),
});

export const categoryConditionSchema = z.discriminatedUnion("op", [
  z.object({ field: z.literal("category"), op: z.literal("is_empty") }),
  z.object({
    field: z.literal("category"),
    op: z.literal("in"),
    values: list(uuid),
  }),
]);

export const conditionSchema = z.discriminatedUnion("field", [
  descriptionConditionSchema,
  amountConditionSchema,
  directionConditionSchema,
  currencyConditionSchema,
  productConditionSchema,
  institutionConditionSchema,
  productKindConditionSchema,
  dateRangeConditionSchema,
  dayOfMonthConditionSchema,
  weekdayConditionSchema,
  locationConditionSchema,
  merchantCategoryCodeConditionSchema,
  categoryConditionSchema,
]);

export type AutomationCondition = z.output<typeof conditionSchema>;
/** What a client may send (nulls allowed where the output drops them). */
export type AutomationConditionInput = z.input<typeof conditionSchema>;
export type ConditionOf<F extends ConditionField> = Extract<
  AutomationCondition,
  { field: F }
>;

export const conditionsSchema = z
  .array(conditionSchema)
  .min(1, { error: "Add at least one condition" })
  .max(AUTOMATION_CONDITIONS_MAX);

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** set_location: a place, a city, a country, a pin (latitude + longitude)
 *  or any of them (V053's automation_location_is_valid); only rows with no
 *  location get it. */
export const locationActionSchema = z
  .strictObject({
    name: text.optional(),
    city: text.optional(),
    country: text.optional(),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
  })
  .check((ctx) => {
    const loc = ctx.value;
    const hasLat = loc.latitude !== undefined;
    const hasLng = loc.longitude !== undefined;
    if (hasLat !== hasLng) {
      ctx.issues.push({
        code: "custom",
        input: loc,
        path: [hasLat ? "longitude" : "latitude"],
        message: "Set both latitude and longitude",
      });
    } else if (
      !hasLat &&
      loc.name === undefined &&
      loc.city === undefined &&
      loc.country === undefined
    ) {
      ctx.issues.push({
        code: "custom",
        input: loc,
        message: "Set a place, a city, a country or a pin",
      });
    }
  });

/** Unknown keys are refused (not stripped): a misspelt action would otherwise
 *  save an automation that silently does less than asked. */
export const actionsSchema = z
  .strictObject({
    set_category: uuid.optional(),
    set_description: text.optional(),
    set_note: text.optional(),
    mark_internal_transfer: z.literal(true).optional(),
    set_location: locationActionSchema.optional(),
    /** A rubro for rows whose source reported none (V060); the route checks
     *  the code is known. */
    set_merchant_category: merchantCategoryCode.optional(),
  })
  .refine((actions) => ACTION_KEYS.some((key) => actions[key] !== undefined), {
    error: "Set at least one action",
  });

export type AutomationActions = z.output<typeof actionsSchema>;

// ---------------------------------------------------------------------------
// API bodies
// ---------------------------------------------------------------------------

const name = z
  .string()
  .trim()
  .min(1, { error: "Must not be blank" })
  .max(AUTOMATION_NAME_MAX_LENGTH);

const priority = z.int().min(AUTOMATION_PRIORITY_MIN).max(AUTOMATION_PRIORITY_MAX);

/** What the matching reads: conditions, how they combine, the actions and
 *  the rank. Shared by create, edit and preview. */
export const automationDefinitionSchema = z.object({
  matchMode: z.enum(AUTOMATION_MATCH_MODES).default("all"),
  conditions: conditionsSchema,
  actions: actionsSchema,
  priority: priority.default(0),
});

export type AutomationDefinition = z.output<typeof automationDefinitionSchema>;
export type AutomationDefinitionInput = z.input<typeof automationDefinitionSchema>;

/** POST /api/automations. */
export const createAutomationSchema = automationDefinitionSchema.extend({
  name,
  enabled: z.boolean().default(true),
  preset: z.enum(AUTOMATION_PRESETS).nullish().transform((p) => p ?? null),
  /** Apply it to the existing rows it matches right away (default on). */
  applyToExisting: z.boolean().default(true),
});

export type CreateAutomationInput = z.output<typeof createAutomationSchema>;

/** PATCH /api/automations/[id]: any subset of the fields. */
export const updateAutomationSchema = z
  .object({
    name: name.optional(),
    enabled: z.boolean().optional(),
    priority: priority.optional(),
    matchMode: z.enum(AUTOMATION_MATCH_MODES).optional(),
    conditions: conditionsSchema.optional(),
    actions: actionsSchema.optional(),
    preset: z.enum(AUTOMATION_PRESETS).nullable().optional(),
    /** Recompute the rows it owned or now matches (default on). */
    recompute: z.boolean().default(true),
  })
  .refine(
    (body) =>
      Object.entries(body).some(([key, v]) => key !== "recompute" && v !== undefined),
    {
      error:
        "Include at least one of: name, enabled, priority, matchMode, conditions, actions, preset",
    }
  );

export type UpdateAutomationInput = z.output<typeof updateAutomationSchema>;

/** DELETE /api/automations/[id]?recompute=true|false (default true). */
export const deleteAutomationQuerySchema = z.object({
  recompute: z
    .enum(["true", "false"], { error: "Expected true or false" })
    .optional()
    .transform((v) => v !== "false"),
});

/** POST /api/automations/preview. */
export const previewAutomationSchema = z.object({
  definition: automationDefinitionSchema,
  /** The automation being edited: its stored version is replaced by this
   *  definition, and it keeps its rank among same-priority ones. */
  selfId: uuid.optional(),
  /** Narrows the matches (and their counts) like a transaction search. */
  search: searchQuerySchema,
  limit: z.int().min(1).max(PREVIEW_LIMIT_MAX).default(PREVIEW_LIMIT_DEFAULT),
});

export type PreviewAutomationInput = z.output<typeof previewAutomationSchema>;

/** POST /api/automations/reapply: one automation's scope, or every row. */
export const reapplyAutomationsSchema = z.object({
  automationId: uuid.optional(),
});

/** An automation as the API returns it. */
export interface ApiAutomation {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  matchMode: (typeof AUTOMATION_MATCH_MODES)[number];
  conditions: AutomationCondition[];
  actions: AutomationActions;
  preset: (typeof AUTOMATION_PRESETS)[number] | null;
  createdAt: string;
  updatedAt: string;
}

/** One row of a preview sample. */
export interface AutomationPreviewRow {
  id: string;
  date: string;
  /** The raw scraped text, which description conditions match. */
  description: string;
  /** What the row shows today. */
  displayDescription: string;
  amount: number;
  currency: string;
  productName: string;
  /** The action keys this definition would change on the row. */
  pendingActions: ActionKey[];
  /** Every action of the definition: pending, or why not. */
  outcomes: ActionOutcome[];
}

/** What one action would do on one row. */
export type ActionOutcome =
  | { action: ActionKey; pending: true }
  | {
      action: ActionKey;
      pending: false;
      reason: BlockReason;
      /** For `outranked`: the automation that keeps the field. */
      automationId?: string;
      automationName?: string;
      automationPriority?: number;
    };

/** An automation that keeps an action's field on some matched rows. */
export interface OutrankingAutomation {
  id: string;
  name: string;
  priority: number;
  /** Matched rows where it wins the field. */
  count: number;
}

/** One action over every matched row (not only the sample). */
export interface ActionSummary {
  /** Rows the action would change. */
  pending: number;
  /** Rows it would not change, by reason. */
  blocked: Partial<Record<BlockReason, number>>;
  /** The automations that outrank it, most rows first (a few at most). */
  outranking: OutrankingAutomation[];
  /** The highest priority among every outranking automation (null: none),
   *  so one above it wins every outranked row. */
  outrankingMaxPriority: number | null;
}

export interface AutomationPreviewResult {
  /** Non-deleted rows the conditions match (search applied). */
  matchCount: number;
  /** Of those, the rows at least one action would change. */
  wouldChangeCount: number;
  /** Per action of the definition, over every match. */
  actionSummary: Partial<Record<ActionKey, ActionSummary>>;
  /** Up to `limit` matches, newest first. */
  sample: AutomationPreviewRow[];
}
