import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  date,
  timestamp,
  numeric,
  jsonb,
  uniqueIndex,
  unique,
  index,
  primaryKey,
  customType,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import type {
  ProductAttributes,
  ProductKind,
  ProductMetrics,
} from "@chanchito/product-model";
import type { MonitorDisplay, MonitorThreshold } from "@/lib/monitors/types";

// Kind vocabulary, roles, and labels are generated from the shared registry
// (packages/product-model); re-exported here so callers keep one import path.
export {
  PRODUCT_KINDS,
  ASSET_KINDS,
  LIABILITY_KINDS,
  KIND_INFO,
} from "@chanchito/product-model";
export type {
  ProductAttributes,
  ProductKind,
  ProductMetrics,
} from "@chanchito/product-model";

// ---------------------------------------------------------------------------
// Core hierarchy: users -> accounts (enrollment at an institution) -> products
// ---------------------------------------------------------------------------

// Users (schema.org/Person)
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Institutions: the platform — bank, fintech, exchange (schema.org/FinancialService)
export const institutions = pgTable("institutions", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("other"),
  country: text("country"),
  url: text("url"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Accounts: a user's enrollment at one institution (what you log into)
export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    institutionId: uuid("institution_id")
      .notNull()
      .references(() => institutions.id),
    name: text("name").notNull().default("Personal"),
    isActive: boolean("is_active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_accounts_user_institution_name").on(
      table.userId,
      table.institutionId,
      table.name
    ),
    index("idx_accounts_user").on(table.userId),
    index("idx_accounts_institution").on(table.institutionId),
  ]
);

// Products: the money-holding elements (schema.org/FinancialProduct).
// Renamed from the old `accounts` table — rows kept their UUIDs.
// Per-kind payloads (typed by the shared registry):
//   attributes -> slow-changing identity/config, shallow-merged on write
//   metrics    -> latest per-scrape observation; history in product_snapshots
export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    parentProductId: uuid("parent_product_id").references(
      (): AnyPgColumn => products.id
    ),
    kind: text("kind").$type<ProductKind>().notNull(),
    name: text("name").notNull(),
    // The scrapers' name for the product (V027), refreshed on every scrape;
    // `name` equals it until the user renames the product.
    defaultName: text("default_name").notNull(),
    // Create-only, institution-unique identifier; never changes on rename.
    slug: text("slug").notNull(),
    currency: text("currency").notNull().default("CLP"),
    externalRef: text("external_ref"),
    attributes: jsonb("attributes")
      .$type<ProductAttributes | Record<string, never>>()
      .notNull()
      .default({}),
    metrics: jsonb("metrics").$type<ProductMetrics | null>(),
    // Denormalized latest headline (metrics.headline()); history lives in
    // product_snapshots. balance_as_of also moves when an unchanged balance
    // is re-confirmed.
    currentBalance: numeric("current_balance", { precision: 20, scale: 8 }),
    balanceAsOf: timestamp("balance_as_of", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_products_account_slug").on(table.accountId, table.slug),
    index("idx_products_account").on(table.accountId),
  ]
);

// Product observation history: one row per metrics change (not one per scrape).
// `balance` is the headline; `metrics` the full typed payload at `as_of`
// (empty `{}` for rows that predate typed observations).
export const productSnapshots = pgTable(
  "product_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id),
    balance: numeric("balance", { precision: 20, scale: 8 }).notNull(),
    metrics: jsonb("metrics")
      .$type<ProductMetrics | Record<string, never>>()
      .notNull()
      .default({}),
    asOf: timestamp("as_of", { withTimezone: true }).notNull().defaultNow(),
    source: text("source").notNull().default("scraper"),
  },
  (table) => [
    uniqueIndex("product_snapshots_product_id_as_of_key").on(
      table.productId,
      table.asOf
    ),
    index("idx_product_snapshots_product").on(table.productId),
  ]
);

// Exchange rates an institution publishes itself, read by its scraper (V024).
// product_id NULL = institution-wide; a product-scoped row also carries the
// product's institution_id. Current value only: a rescrape overwrites it and
// moves observed_at. Resolution and staleness live in lib/rates.
export const exchangeRates = pgTable(
  "exchange_rates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    institutionId: uuid("institution_id")
      .notNull()
      .references(() => institutions.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, {
      onDelete: "cascade",
    }),
    baseCurrency: text("base_currency").notNull(),
    quoteCurrency: text("quote_currency").notNull().default("CLP"),
    // Quote units per 1 base unit.
    rate: numeric("rate", { precision: 20, scale: 8 }).notNull(),
    // Spanish UI label of where the rate was read.
    source: text("source").notNull(),
    // Validity date printed by the institution, when it shows one.
    reportedAsOf: date("reported_as_of"),
    // Last scrape that read this value.
    observedAt: timestamp("observed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("exchange_rates_scope_pair_idx").on(
      table.institutionId,
      sql`COALESCE(${table.productId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      table.baseCurrency,
      table.quoteCurrency
    ),
  ]
);

// One exchange_rates reading per scope, currency pair and day (V057), kept by
// the scrapers' writer for the product page's rate history chart.
export const exchangeRateObservations = pgTable(
  "exchange_rate_observations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    institutionId: uuid("institution_id")
      .notNull()
      .references(() => institutions.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, {
      onDelete: "cascade",
    }),
    baseCurrency: text("base_currency").notNull(),
    quoteCurrency: text("quote_currency").notNull().default("CLP"),
    // The day the rate is valid for: reported_as_of, else the Santiago scrape day.
    observedOn: date("observed_on").notNull(),
    // Quote units per 1 base unit.
    rate: numeric("rate", { precision: 20, scale: 8 }).notNull(),
    source: text("source").notNull(),
    reportedAsOf: date("reported_as_of"),
    // Last scrape that read it that day.
    observedAt: timestamp("observed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("exchange_rate_observations_scope_day_idx").on(
      table.institutionId,
      sql`COALESCE(${table.productId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      table.baseCurrency,
      table.quoteCurrency,
      table.observedOn
    ),
  ]
);

// Daily closing prices of a product's unit (a stock), read by its scraper
// (V038). One row per product and trading day; a rescrape updates a changed
// price in place and nothing is pruned. `priceDate` is the trading day (the
// daily bar's UTC date), a plain YYYY-MM-DD string.
export const productPrices = pgTable(
  "product_prices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    priceDate: date("price_date", { mode: "string" }).notNull(),
    // Closing price per unit.
    price: numeric("price", { precision: 20, scale: 8 }).notNull(),
    // The product's currency when the scraper wrote it.
    currency: text("currency").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_product_prices_product_date").on(
      table.productId,
      table.priceDate
    ),
  ]
);

// ---------------------------------------------------------------------------
// Transactions & categorization
// ---------------------------------------------------------------------------

// Categories
export const categories = pgTable("categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  parentId: uuid("parent_id").references((): AnyPgColumn => categories.id),
  color: text("color"),
  icon: text("icon"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// How an automation combines its conditions (V052): all = AND, any = OR.
export const AUTOMATION_MATCH_MODES = ["all", "any"] as const;
export type AutomationMatchMode = (typeof AUTOMATION_MATCH_MODES)[number];

// Which builder made an automation (V052). A UI hint only; matching ignores it.
export const AUTOMATION_PRESETS = [
  "alias",
  "category",
  "internal_transfer",
  "custom",
] as const;
export type AutomationPreset = (typeof AUTOMATION_PRESETS)[number];

// Automations (V052): conditions on a transaction and actions that fill its
// EMPTY fields, materialized on insert (trigger) and on recompute
// (recompute_automations). Replaces category_rules and description_aliases.
// Each field goes to the highest-ranked matching enabled automation that sets
// it: priority desc, createdAt asc, id asc. The JSON shapes are validated in
// SQL (automation_definition_is_valid); see V052 for every condition kind.
export const automations = pgTable(
  "automations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    priority: integer("priority").notNull().default(0),
    matchMode: text("match_mode")
      .$type<AutomationMatchMode>()
      .notNull()
      .default("all"),
    conditions: jsonb("conditions").$type<unknown[]>().notNull(),
    actions: jsonb("actions").$type<Record<string, unknown>>().notNull(),
    preset: text("preset").$type<AutomationPreset>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_automations_rank").on(
      table.priority.desc(),
      table.createdAt,
      table.id
    ),
  ]
);

// A card movement's billing state (V044, CHECK chk_transactions_billing_status):
// por facturar, facturado.
export const BILLING_STATUSES = ["unbilled", "billed"] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

// Transactions: one money movement on a product
export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id),
    description: text("description").notNull(),
    // One-time per-row override the user set (V034). For a scraped row (with an
    // external_id) `description` stays the immutable scraped text; a manual row
    // edits description directly. Display only: matching keys on raw
    // `description`.
    customDescription: text("custom_description"),
    // Description an automation set (V052, set_description). Display is
    // COALESCE(customDescription, autoDescription, description).
    autoDescription: text("auto_description"),
    // Signed, in the product's currency (products.currency). NUMERIC(18, 2)
    // since V023 so foreign-currency movements keep their cents. postgres.js
    // hands NUMERIC over as a string; mode "number" converts it on every
    // select of this column, so callers keep getting (and inserting) numbers.
    // Raw sql`` over the column (e.g. SUM(amount)) bypasses that mapping and
    // must convert its result itself.
    amount: numeric("amount", { precision: 18, scale: 2, mode: "number" })
      .notNull(),
    transactionDate: date("transaction_date").notNull(),
    // When the institution posted the movement, where it reports that apart
    // from when the movement occurred (V019). Nullable: most sources report a
    // single date. Never part of a dedup key.
    accountingDate: date("accounting_date"),
    categoryId: uuid("category_id").references(() => categories.id),
    scheduledMonth: date("scheduled_month"),
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    isInternalTransfer: boolean("is_internal_transfer")
      .notNull()
      .default(false),
    isManuallyCategorized: boolean("is_manually_categorized")
      .notNull()
      .default(false),
    notes: text("notes"),
    // Optional location (V025), every column independent; the coordinates are
    // set together or not at all. Scrapers only fill NULL columns, and never
    // touch a row whose location the user set or cleared (locationIsManual).
    locationName: text("location_name"),
    locationCity: text("location_city"),
    locationCountry: text("location_country"),
    locationLatitude: numeric("location_latitude", {
      precision: 9,
      scale: 6,
      mode: "number",
    }),
    locationLongitude: numeric("location_longitude", {
      precision: 9,
      scale: 6,
      mode: "number",
    }),
    locationIsManual: boolean("location_is_manual").notNull().default(false),
    // Whether a card movement is on a statement yet (V044), as its source
    // reported it; NULL when the source did not say. Scrapers only move it
    // forward (never back from "billed") and keep the first statementDate, the
    // closing date of the statement that billed it (billed rows only). Not
    // editable from the dashboard.
    billingStatus: text("billing_status").$type<BillingStatus>(),
    statementDate: date("statement_date"),
    // ISO 18245 MCC (4 digits, V055), NULL when unreported; scrapers only fill a NULL code.
    // Labels: merchant_category_label().
    merchantCategoryCode: text("merchant_category_code"),
    // Rubro set by hand or by set_merchant_category (V060) while merchantCategoryCode
    // is NULL; read via transaction_merchant_category().
    assignedMerchantCategoryCode: text("assigned_merchant_category_code"),
    // A movement the source has not confirmed yet (V055), as the
    // source last reported it. Never true on a billed row (CHECK).
    isPending: boolean("is_pending").notNull().default(false),
    // What the merchant charged in its own currency (V054), for a purchase
    // billed in another one; signed like amount. Both NULL or both set.
    originalAmount: numeric("original_amount", {
      precision: 18,
      scale: 2,
      mode: "number",
    }),
    originalCurrency: text("original_currency"),
    // Set when the user deletes an imported (external_id) row; NULL while
    // visible (V033). The row keeps its (product_id, external_id) key so
    // scrapers and CSV re-imports skip it instead of importing it again.
    // Every dashboard read filters `deleted_at IS NULL`; the writer's lookups
    // deliberately do not. Manual rows (no external_id) are hard-deleted.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // "scraper" when a scraper cleanup set deleted_at (V045; a later scrape may
    // restore it), NULL when visible or deleted by the user. Scraper logic only.
    deletedBy: text("deleted_by"),
    // Provenance (V052): the automation that wrote each field; NULL when the
    // field is unset or was set by hand (or, for the transfer flag, by a
    // scraper). Recompute resets only fields with provenance; a BEFORE UPDATE
    // trigger clears a field's column on any write that does not set it, so
    // routes need not. No FK: deleting an automation recomputes the rows it
    // owns first (automation_scope).
    categoryAutomationId: uuid("category_automation_id"),
    descriptionAutomationId: uuid("description_automation_id"),
    notesAutomationId: uuid("notes_automation_id"),
    internalTransferAutomationId: uuid("internal_transfer_automation_id"),
    // Set by trg_transactions_track_manual_edits when notes / the transfer flag
    // change by hand; automations then never fill them (V052).
    // Automation that set the location texts and coordinates (set_location,
    // V052; coordinates since V053).
    locationAutomationId: uuid("location_automation_id"),
    assignedMerchantCategoryAutomationId: uuid("assigned_merchant_category_automation_id"),
    // Set by the same trigger when the assigned rubro is set or cleared by hand (V060).
    assignedMerchantCategoryIsManual: boolean("assigned_merchant_category_is_manual")
      .notNull()
      .default(false),
    notesIsManual: boolean("notes_is_manual").notNull().default(false),
    internalTransferIsManual: boolean("internal_transfer_is_manual")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_transactions_product_external").on(
      table.productId,
      table.externalId
    ),
    index("idx_transactions_product_date").on(
      table.productId,
      table.transactionDate
    ),
    index("idx_transactions_scheduled_month").on(table.scheduledMonth),
  ]
);

// Standard rubro groups (V058): fixed reference data, never written by the app.
export const merchantCategoryGroups = pgTable("merchant_category_groups", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  color: text("color").notNull(),
  icon: text("icon"),
  sortOrder: integer("sort_order").notNull().unique(),
});

// MCC -> Spanish label and rubro group (V055, V058); prefer merchant_category_label()
// and merchant_category_group(), which add the network ranges and defaults.
export const merchantCategoryCodes = pgTable("merchant_category_codes", {
  code: text("code").primaryKey(),
  label: text("label").notNull(),
  groupSlug: text("group_slug")
    .notNull()
    .references(() => merchantCategoryGroups.slug),
});

// ---------------------------------------------------------------------------
// Wealth & recurring items
// ---------------------------------------------------------------------------

// Wealth snapshots: legacy totals for pre-migration dates. The wealth series
// is derived from product_snapshots (see lib/wealth); these rows are
// read-only history, except for backdating through POST /api/wealth before
// the derived series starts.
export const wealthSnapshots = pgTable("wealth_snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  snapshotDate: date("snapshot_date").notNull().unique(),
  patrimonio: integer("patrimonio").notNull(),
  deuda: integer("deuda").notNull().default(0),
  fintualBalance: integer("fintual_balance"),
  mercadopagoBalance: integer("mercadopago_balance"),
  banchileSavings: integer("banchile_savings"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Budget item kinds (V043, CHECK fixed_expenses_kind_check): Gasto fijo,
// Consumo estimado, Ahorro.
export const FIXED_EXPENSE_KINDS = ["fixed", "estimated", "savings"] as const;
export type FixedExpenseKind = (typeof FIXED_EXPENSE_KINDS)[number];

// Fixed expenses: the items of the monthly budget (Presupuesto)
export const fixedExpenses = pgTable("fixed_expenses", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  amount: integer("amount").notNull(),
  kind: text("kind").$type<FixedExpenseKind>().notNull().default("fixed"),
  isShared: boolean("is_shared").notNull().default(false),
  sharedRatio: numeric("shared_ratio", { precision: 5, scale: 4 }),
  activeFrom: date("active_from"),
  activeTo: date("active_to"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// The monthly income the Presupuesto page splits (V043): a single row whose
// boolean id is always true; no row reads as an income of 0.
export const budgetSettings = pgTable("budget_settings", {
  id: boolean("id").primaryKey().default(true),
  monthlyIncome: integer("monthly_income").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Internal transfer lifecycle. The column has no CHECK constraint (V004), so
// the API validates against this list.
export const TRANSFER_STATUSES = ["pending", "resolved"] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

// Internal transfers (between products)
export const internalTransfers = pgTable("internal_transfers", {
  id: uuid("id").primaryKey().defaultRandom(),
  description: text("description").notNull(),
  amount: integer("amount").notNull(),
  fromProductId: uuid("from_product_id").references(() => products.id),
  toProductId: uuid("to_product_id").references(() => products.id),
  // The scraped rows this transfer accounts for (V028): the outgoing one on
  // fromProductId and the incoming one on toProductId. Each is optional (a
  // product without a transaction feed has nothing to link) and unique, so a
  // row serves at most one transfer. While linked, the row carries
  // is_internal_transfer and drops out of the Gastos/Ingresos totals.
  fromTransactionId: uuid("from_transaction_id")
    .references(() => transactions.id, { onDelete: "set null" })
    .unique("uq_internal_transfers_from_transaction"),
  toTransactionId: uuid("to_transaction_id")
    .references(() => transactions.id, { onDelete: "set null" })
    .unique("uq_internal_transfers_to_transaction"),
  transferDate: date("transfer_date").notNull(),
  status: text("status").$type<TransferStatus>().notNull().default("pending"),
  // Created by an automatic suggestion confirm (V032); editing its links by
  // hand clears it.
  autoLinked: boolean("auto_linked").notNull().default(false),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Category suggestions the user dismissed (V042): the normalised description
// (lib/category-suggestions) and the category it suggested. One row per pair.
export const dismissedCategorySuggestions = pgTable(
  "dismissed_category_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    normalizedDescription: text("normalized_description").notNull(),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "cascade" }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_dismissed_category_suggestions").on(
      table.normalizedDescription,
      table.categoryId
    ),
    index("idx_dismissed_category_suggestions_category").on(table.categoryId),
  ]
);

// Transfer suggestions the user dismissed (V031): the outgoing row and the
// incoming one of a pair, or a null target for a one-sided suggestion. One row
// per (source, target), the null target included.
export const dismissedTransferSuggestions = pgTable(
  "dismissed_transfer_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceTransactionId: uuid("source_transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    targetTransactionId: uuid("target_transaction_id").references(
      () => transactions.id,
      { onDelete: "cascade" }
    ),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_dismissed_transfer_suggestions_pair")
      .on(table.sourceTransactionId, table.targetTransactionId)
      .nullsNotDistinct(),
    index("idx_dismissed_transfer_suggestions_target").on(
      table.targetTransactionId
    ),
  ]
);

// Confirmed transfer suggestions, kept as patterns (V031): later rows with the
// same products and description prefix (see lib/transfer-suggestions
// descriptionPrefix) rank first.
export const confirmedTransferPatterns = pgTable(
  "confirmed_transfer_patterns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceProductId: uuid("source_product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    targetProductId: uuid("target_product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    descriptionPrefix: text("description_prefix").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_confirmed_transfer_patterns").on(
      table.sourceProductId,
      table.targetProductId,
      table.descriptionPrefix
    ),
    index("idx_confirmed_transfer_patterns_target").on(table.targetProductId),
  ]
);

// Scraper runs
export const scraperRuns = pgTable(
  "scraper_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    method: text("method").notNull(),
    institution: text("institution").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").notNull().default("running"),
    transactionsImported: integer("transactions_imported").default(0),
    errorMessage: text("error_message"),
  },
  (table) => [
    index("idx_scraper_runs_method_institution_date").on(
      table.method,
      table.institution,
      table.startedAt,
    ),
  ]
);

// ---------------------------------------------------------------------------
// Monitors
// ---------------------------------------------------------------------------

// User-defined monitors: one left expression plus {severity, comparator,
// expression} thresholds, all persisted in uuid-ref form and evaluated on
// read (see lib/monitors). display is passed raw like product metrics.
export const monitors = pgTable("monitors", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  description: text("description"),
  currency: text("currency").notNull().default("CLP"),
  expression: text("expression").notNull(),
  thresholds: jsonb("thresholds").$type<MonitorThreshold[]>().notNull(),
  display: jsonb("display")
    .$type<MonitorDisplay>()
    .notNull()
    .default({ chart: "line", show_margin: true }),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Monitor adjustments ("variaciones", V040): a transaction to ignore for one
// monitor. From its transaction_date to the end of that month, every
// threshold shifts so the comparison reads as if it never happened on its
// product. Applied on read (see lib/monitors/evaluate thresholdShift).
export const monitorAdjustments = pgTable(
  "monitor_adjustments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    // The transaction to ignore for this monitor (V040). Its product, date
    // and amount drive the threshold shift; a soft-deleted one stops applying.
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    // First day of the month to apply it to (V062); null = its date's month.
    effectiveMonth: date("effective_month"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_monitor_adjustments_monitor_transaction").on(
      table.monitorId,
      table.transactionId
    ),
    index("idx_monitor_adjustments_transaction").on(table.transactionId),
  ]
);

// ---------------------------------------------------------------------------
// Scraper credentials (V048, V049)
// ---------------------------------------------------------------------------

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  toDriver(value) {
    return Buffer.from(value);
  },
  fromDriver(value) {
    return new Uint8Array(value);
  },
});

// The scraper service's key ring (V049): every public key it published, at
// most one `active` (the one the dashboard seals to; see lib/credentials).
// The private halves never leave the scraper service. A row can only be
// written under the active key (V049's trigger locks it FOR SHARE).
export const credentialKeys = pgTable(
  "credential_keys",
  {
    keyId: text("key_id").primaryKey(),
    algorithm: text("algorithm").notNull(),
    publicKey: bytea("public_key").notNull(),
    status: text("status").$type<"active" | "retired">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    rotationFailedAt: timestamp("rotation_failed_at", { withTimezone: true }),
    rotationError: text("rotation_error"),
  },
  (table) => [
    uniqueIndex("credential_keys_one_active")
      .on(sql`(true)`)
      .where(sql`${table.status} = 'active'`),
  ]
);

// One sealed field per row: HPKE enc || ciphertext, bound to its scheme,
// institution, field and key. Never selected by the dashboard's read paths:
// they read the metadata columns only.
export const institutionCredentials = pgTable(
  "institution_credentials",
  {
    institutionSlug: text("institution_slug").notNull(),
    fieldKey: text("field_key").notNull(),
    scheme: text("scheme").notNull(),
    keyId: text("key_id").notNull(),
    sealed: bytea("sealed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.institutionSlug, table.fieldKey] })]
);

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export const usersRelations = relations(users, ({ many }) => ({
  accounts: many(accounts),
}));

export const institutionsRelations = relations(institutions, ({ many }) => ({
  accounts: many(accounts),
}));

export const accountsRelations = relations(accounts, ({ one, many }) => ({
  user: one(users, {
    fields: [accounts.userId],
    references: [users.id],
  }),
  institution: one(institutions, {
    fields: [accounts.institutionId],
    references: [institutions.id],
  }),
  products: many(products),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  account: one(accounts, {
    fields: [products.accountId],
    references: [accounts.id],
  }),
  parent: one(products, {
    fields: [products.parentProductId],
    references: [products.id],
  }),
  transactions: many(transactions),
  snapshots: many(productSnapshots),
}));

export const productSnapshotsRelations = relations(
  productSnapshots,
  ({ one }) => ({
    product: one(products, {
      fields: [productSnapshots.productId],
      references: [products.id],
    }),
  })
);

export const transactionsRelations = relations(transactions, ({ one }) => ({
  product: one(products, {
    fields: [transactions.productId],
    references: [products.id],
  }),
  category: one(categories, {
    fields: [transactions.categoryId],
    references: [categories.id],
  }),
}));

