# Architecture

## System Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         Browser (User)                          │
│                      http://localhost:3000                      │
└────────────────────────────────┬────────────────────────────────┘
                                 │
                                 ▼
┌─────────────────────────────────────────────────────────────────┐
│                     Dashboard (Next.js 16)                      │
│             (+ Gastos, Presupuesto, Transferencias)             │
│  ┌──────────┐  ┌───────────┐  ┌───────────┐  ┌───────────────┐  │
│  │  Inicio  │  │ Monitores │  │ Historial │  │ Instituciones │  │
│  │ (alerts) │  │ (charts)  │  │  (chart)  │  │  (products)   │  │
│  └────┬─────┘  └─────┬─────┘  └─────┬─────┘  └───────┬───────┘  │
│       │              │              │                │          │
│       ▼              ▼              ▼                ▼          │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │                    API Routes (/api/*)                    │  │
│  │  monitors (+ adjustments) | institutions | wealth         │  │
│  │  transactions | import | fixed-expenses | transfers       │  │
│  │  budget-settings                                          │  │
│  │  categories | accounts | scrapers | auth                  │  │
│  │  institutions/refresh (→ scraper control endpoint)        │  │
│  └─────────────────────────────┬─────────────────────────────┘  │
│                                │                                │
│  ┌─────────────────────────────┴─────────────────────────────┐  │
│  │  Drizzle ORM + lib/monitors + networth.ts + rates.ts      │  │
│  └─────────────────────────────┴─────────────────────────────┘  │
└────────────────────────────────┼────────────────────────────────┘
                                 │
                                 ▼
┌─────────────────────────────────────────────────────────────────┐
│                     PostgreSQL 16 (Alpine)                      │
│                      127.0.0.1:5435 (host)                      │
│                                                                 │
│  users | institutions | accounts | products | product_snapshots │
│  transactions | categories | automations | monitors             │
│  monitor_adjustments | fixed_expenses | internal_transfers      │
│  dismissed_transfer_suggestions | confirmed_transfer_patterns   │
│  dismissed_category_suggestions | budget_settings               │
│  scraper_runs | product_prices | wealth_snapshots (legacy)      │
└────────────────────────────────▲────────────────────────────────┘
                                 │
                                 │ writes directly (psycopg3)
                                 │
┌────────────────────────────────┼────────────────────────────────┐
│                     Scrapers (Python 3.12)                      │
│                                                                 │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │                        APScheduler                        │  │
│  │                                                           │  │
│  │  ┌─────────┐ ┌──────┐ ┌───────────┐ ┌───────────────────┐ │  │
│  │  │ Fintual │ │ Buda │ │ BanChile  │ │    MACH / Tenpo   │ │  │
│  │  │Merc.Pago│ │Skipo │ │ BCI Lider │ │  shared IMAP 30m  │ │  │
│  │  │  (6h)   │ │ (1h) │ │ Santander │ │                   │ │  │
│  │  │         │ │      │ │ Falabella │ │                   │ │  │
│  │  │         │ │      │ │   (24h)   │ │                   │ │  │
│  │  └────┬────┘ └──┬───┘ └─────┬─────┘ └─────────┬─────────┘ │  │
│  │       │         │           │                 │           │  │
│  │       ▼         ▼           ▼                 ▼           │  │
│  │  ┌─────────────────────────────────────────────────────┐  │  │
│  │  │                  DB Writer (upsert)                 │  │  │
│  │  │  transactions + product_snapshots + scraper_runs    │  │  │
│  │  └─────────────────────────────────────────────────────┘  │  │
│  └───────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

## Data Flow

```
                  ┌────────────────┐
                  │   Bank APIs,   │
                  │  websites and  │
                  │ e-mail inboxes │
                  └────────┬───────┘
                           │
             ┌─────────────┼─────────────┐
             ▼             ▼             ▼
        ┌──────────┐ ┌───────────┐ ┌───────────┐
        │ Fintual  │ │ BanChile  │ │   MACH    │
        │Buda Skipo│ │ BCI Lider │ │   Tenpo   │
        │  (APIs)  │ │ Santander │ │  (IMAP)   │
        │          │ │ Falabella │ │           │
        │          │ │ Merc.Pago │ │           │
        │          │ │ (browser) │ │           │
        └────┬─────┘ └─────┬─────┘ └─────┬─────┘
             │             │             │
             ▼             ▼             ▼
        ┌────────────────────────────────────┐
        │         ScrapedTransaction         │
        │         ScrapedProduct             │
        │         ScrapedExchangeRate        │
        │         ScrapedPriceHistory        │
        │   (pydantic envelopes from         │
        │    packages/product-model)         │
        └──────────────────┬─────────────────┘
                           │
                           ▼
        ┌────────────────────────────────────┐
        │  DB Writer                         │
        │  - upsert_transactions()           │
        │  - upsert_product()                │
        │  - upsert_exchange_rate()          │
        │  - upsert_price_history()          │
        │  - start/finish_scraper_run()      │
        │  - ON CONFLICT DO NOTHING (dedup)  │
        └──────────────────┬─────────────────┘
                           │
                           ▼
        ┌────────────────────────────────────┐
        │           PostgreSQL               │
        └──────────────────┬─────────────────┘
                           │
                           ▼
        ┌────────────────────────────────────┐
        │  Dashboard API (Next.js)           │
        │  - monitors: evaluate expressions  │
        │    over products (+ ajustes) +      │
        │    replay history from              │
        │    product_snapshots -> status,     │
        │    margin, history                  │
        │  - wealth: reads product_snapshots │
        │    -> computes derived metrics     │
        └──────────────────┬─────────────────┘
                           │
                           ▼
        ┌────────────────────────────────────┐
        │          Browser (React)           │
        │  - Inicio: monitors in alert +     │
        │    upcoming payments +             │
        │    scraper status                  │
        │  - Monitor cards + detail,         │
        │    Variaciones (adjustments)       │
        │  - Monitor and wealth charts       │
        │    (Recharts)                      │
        │  - Institution and product tables  │
        └────────────────────────────────────┘
```

## Monitors and variaciones

Monitors replaced the old budget engine (the Planificacion and Configuracion
pages, whose tables V016 dropped). A monitor is one stored equation
(`monitors`, V015): a left expression over product values compared against an
`alert` threshold and an optional `warning` one, each a comparator plus an
expression. The expression language (`apps/web/src/lib/monitors/expr.ts`) is
arithmetic over product references plus `DAY_OF_MONTH()` and
`DAYS_IN_MONTH()`, so a threshold can ramp through the month the way the old
daily budget did (the builder's "Rampa mensual" preset):

```
left:   banchile:checking:balance - banchile:credit-card:owed   (illustrative slugs)
alert:  <  1000000 - 30000 * (DAY_OF_MONTH() - 1)
```

Nothing is precomputed. `/api/monitors` evaluates every monitor on read against
the current products (currency-denominated references convert into the
monitor's currency via `lib/rates`), and `/api/monitors/[id]` replays one
monitor's history day by day from `product_snapshots`, carrying each product's
latest observation forward, the same way `/api/wealth` builds the net-worth
series (the list only replays a 30-day sparkline for line-chart monitors). A monitor's status is `ok`,
`warning`, `breached` or `no_data`; Inicio lists the ones in `warning` or
`breached`. References are stored in uuid form (`@{product_uuid:field}`) so a
product rename never breaks them, and the API round-trips them to the display
form (`institution:product:field`).

The old sheet's "Variaciones" live on as **monitor adjustments**
(`monitor_adjustments`, V022; links to transactions since V040). A variación
names one transaction its monitor ignores. The transaction's amount is signed
in its product's currency, and `lib/monitors/undo.ts` maps each product kind
to the metric fields a transaction moves and in which direction (asset-style
fields such as `balance`, `available` or `nav` undo with `-amount`; debt-style
`owed` undoes with `+amount`; limits, rates and counts do not move). On each
day, the variaciones that cover it (from their `transaction_date` to their
`end_date` (V063), or to the end of the transaction's month without one, both
days included) are undone on their products' raw values before the engine
converts the references into the monitor currency (same rates as the product
itself, so a USD purchase follows the live rate). The difference becomes a
per-threshold shift, and the value itself stays real:

```
L, T_i  = the left expression and threshold i; u = refs with the day's
          variaciones undone
shift_i = -[(L(u) - T_i(u)) - (L - T_i)]
threshold_i(day) = T_i(day) + shift_i

margin = value - threshold   (for < and <=; threshold - value for > and >=)
```

Comparing the real value against the shifted threshold is the same as
comparing everything on the undone values, so a threshold that reads an
undone product moves too. The shift is an exact difference, so signs and
coefficients (`- owed * 0.7`) come out right and same-day variaciones
combine; a transaction of a product the monitor does not read shifts
nothing, and a no-data side shifts nothing. If only the undo breaks an
expression (a division by zero), the monitor is `no_data` with that reason.
The evaluation's `adjustment` reports the alert threshold's shift; each
threshold carries its own. A soft-deleted transaction (V033) keeps its link
but never applies; a hard-deleted one takes its links with it. `adjustmentOnDate` in
`evaluate.ts` applies them inside `evaluateMonitor`, so the current
evaluation, the history replay, the list sparklines and the edit preview
(against the draft expression) all include them. Days are local
calendar days (see [Calendar days](#calendar-days)), the same unit as
`DAY_OF_MONTH()`. The monitor detail page
manages them ("Variaciones" card) through `/api/monitors/[id]/adjustments`,
which reports each one's current effect on the alert threshold and the
combined shift per day it changes (`lib/monitors/effects.ts`), and picks transactions of the products the left
expression or any threshold references from
`/api/monitors/[id]/adjustments/candidates`.

`lib/budget-engine.ts` survives only as two helpers: `calcWealthMetrics`
(Historial) and `calcPersonalAmount` (Presupuesto).

## Exchange rates

Every CLP figure of a non-CLP product (its "≈ CLP" balance, the institution
subtotals and net-worth totals, the `/api/wealth` series, monitor references)
converts with a rate resolved **per product** in `apps/web/src/lib/rates.ts`,
most specific first:

1. **product**: an `exchange_rates` row for that product and currency;
2. **institution**: a row of the product's institution with `product_id` NULL;
3. **provider**: `getClpRates()`, open.er-api fiat FX pivoted to CLP plus
   Buda's tickers for crypto, cached in memory for 5 minutes.

Skipo's scraper fills the institution level for the coins it holds: it
reads each coin's indicative SELL price in CLP from Skipo on every run, so a
coin Buda's tickers don't cover still converts.

`exchange_rates` (V024) holds the rates institutions publish themselves (a
bank's "Tipo de cambio" for its card), read by their scrapers: one current
value per (institution, product or NULL, base currency, quote currency), with
`rate` in quote units per base unit, a Spanish `source` label, the
`reported_as_of` validity date when the institution prints one, and
`observed_at`, which every scrape that reads the value moves forward. Past
balances are valued at today's resolved rate, as they were with provider rates
alone. The web reads only CLP-quoted rows.

`exchange_rate_observations` (V057) keeps the history: one row per scope,
currency pair and day. The day (`observed_on`) is the `reported_as_of` the
institution prints, else the scrape day in `America/Santiago`.
`upsert_exchange_rate` writes it in the same transaction as the current value;
a re-scrape on the same day updates that day's row (rate, source,
`reported_as_of`, `observed_at`) and a new day adds one. V057 seeded one row
per `exchange_rates` row; nothing older can be rebuilt.

Each request loads one `RateBook` (`lib/rate-book.ts` `getRateBook()`: the
provider rates and every override, in parallel) and converts a product with
`ratesFor(book, { productId, institutionSlug })`, which returns plain
`ClpRates`, so `toClp` and the `lib/networth` helpers are unchanged. A monitor
reference converts both legs of its cross rate with the referenced product's
rates. A failed `exchange_rates` read is logged and degrades to provider rates.

**Staleness**: an override is stale when its `observed_at` falls on an earlier
calendar day than now, both read in `America/Santiago` explicitly
(`isRateStale`, via `Intl` with a `timeZone`, so the process timezone does not
matter). A stale override is still used, never silently swapped for the
provider rate; the UI warns instead. Provider rates are never flagged.

The institutions and product endpoints return the rate behind each non-CLP
product as `product.exchangeRate` (`RateInfo`: `currency`, `rate`, `scope`
product/institution/provider, `source`, `observedAt`, `reportedAsOf`, `stale`;
null for CLP products and unconvertible currencies). The product page shows it
in a "Tipo de cambio" card with a "Desactualizado: no es de hoy" warning, and
the family tables mark a stale "≈ CLP" with an amber icon. The card has no
refresh of its own: the control server has no per-surface scoping, so an
institution rate is reread by the institution page's "Actualizar".

The product endpoint also returns `exchangeRateHistory` for a product whose
rate is an institution or product override: the observations of that same
scope (`scope`, `base`, `quote`, the latest `source`, and `points` of
`{ date, rate }`, oldest first, the latest 1825 days), null for provider rates
or no observations. With 3 or more distinct days
(`lib/institution-fx-history.ts` `showsInstitutionFxHistory`) the product page
shows an "Evolución del tipo de cambio" card: the institution's rate per day
plus, as a fainter line, the market rate of the same days from
`/api/market-rates` (the latest published on or before each day, within
`MARKET_LOOKBACK_DAYS`, as in the per-purchase card). The tooltip gives the
spread (institution rate / market - 1: "sobre" or "bajo mercado") and the CLP
difference per unit; a summary line gives the average, minimum and maximum
spread and the institution rate's change over the days the time range control
shows (only the change when no market line is available).

## Database Schema (ER Diagram)

Core hierarchy (since V009): `users -> accounts -> products`. "Account" always
means the user's enrollment at one institution (what you log into); the
money-holding elements are **products** (schema.org/FinancialProduct).
Per-kind product data (since V011) lives in two JSONB payloads typed by the
shared registry (`packages/product-model`): `attributes` (slow-changing
identity/config, shallow-merged on write) and `metrics` (per-scrape
observation; history in `product_snapshots`, latest denormalized on the
product).

```
users ────────────────┐
  id PK               │
  name, email          │
                       │
institutions ─────────┤       accounts
  id PK               ├──────<  id PK
  slug (unique)        │        user_id FK
  name                 │        institution_id FK
  kind (bank|fintech|  │        name ('Personal')
    exchange|          │        is_active, display_order
    asset_manager|     │
    other)             │
                       │
products ──────────────┘      product_snapshots (history)
  id PK                         id PK
  account_id FK ──────>       < product_id FK
  parent_product_id FK (self:   balance NUMERIC(20,8) -- headline
    debit->checking,            metrics JSONB ('{}' pre-V011)
    línea->cta.cte.)            as_of (unique w/ product_id)
  kind (checking|savings|       source
    vista|wallet|term_deposit|
    credit_card|debit_card|
    prepaid_card|line_of_credit|
    loan|mortgage|investment|
    stock|crypto|other)
  name, currency, external_ref
  default_name                -- scrapers' name; name follows it until renamed (V027)
  slug                        -- create-only, unique per institution (V014)
  attributes JSONB            -- typed identity/config, shallow-merged
  metrics JSONB               -- latest typed observation
  current_balance NUMERIC     -- denormalized headline (metrics.headline())
  balance_as_of               -- last checked (bumps even if unchanged)
  is_active, display_order
  UNIQUE uq_products_identity
    (account_id, kind, currency,
     COALESCE(external_ref, ''))

transactions ──────────┐
  id PK                │      categories
  product_id FK ───────┘        id PK
  description                   name
  amount (numeric(18,2))        parent_id FK (self)
  transaction_date              color, icon
  accounting_date (V019)
  category_id FK ─────────────>
  scheduled_month             automations
  source                        id PK
  external_id (unique w/        name, enabled, priority
    product_id)                 match_mode (all | any)
  is_internal_transfer          conditions JSONB, actions JSONB
  is_manually_categorized       preset (UI hint)
  auto_description (V052)
  *_automation_id (V052)      -- provenance: category_, description_, notes_,
                              -- internal_transfer_, location_,
                              -- assigned_merchant_category_ (V060) (no FK)
  location_name, _city,
    _country (nullable text)
  location_latitude,
    _longitude (numeric(9,6),
    both or neither)
  location_is_manual
  billing_status (V044)       -- unbilled | billed | NULL (not reported)
  statement_date (V044)       -- statement that billed it (billed rows only)
  merchant_category_code      -- ISO 18245 MCC, 4 digits | NULL (not reported);
    (V055)                    -- labels: merchant_category_codes (full list V056) + merchant_category_label()
                              -- rubro groups (V058): merchant_category_groups + merchant_category_group()
  assigned_merchant_category_ -- a known rubro set by hand or by an automation
    code, _is_manual (V060)   -- while the source reported none; effective rubro:
                              -- transaction_merchant_category() (source wins)
  is_pending (V055)           -- unsettled card authorization or unconfirmed
                              -- Buda transfer; never on a billed row
  original_amount,
    _currency (V054)          -- merchant's own amount + ISO alpha code,
                              -- both or neither
  deleted_by (V045)           -- scraper | NULL (visible or user-deleted)


monitors                      monitor_adjustments
  id PK ──────────────────────< monitor_id FK (cascade)
  name, description             id PK
  currency                      transaction_id FK (cascade)
  expression (uuid refs)          -> transactions.id
  thresholds JSONB              unique (monitor_id, transaction_id)
    [{severity, comparator,     end_date (null = month end)
      expression}]              -- the transaction, undone, shifts
                                --   every threshold until end_date
  display JSONB
  is_active

wealth_snapshots (legacy)
  id PK
  snapshot_date (unique)
  patrimonio
  deuda
  fintual_balance
  mercadopago_balance
  banchile_savings
  -- pre-migration totals; the series
  -- is derived from product_snapshots
  -- (lib/wealth); POST only backdates
  -- before the derived series starts


fixed_expenses                internal_transfers
  id PK                         id PK
  name                          description
  amount                        amount
  kind (fixed|estimated|        from_product_id FK
        savings, V043)          to_product_id FK
  is_shared                     from_transaction_id FK (V028)
  shared_ratio                  to_transaction_id FK (V028)
  active_from/to                  -- unique, ON DELETE SET NULL;
  -- the Presupuesto items        -- the scraped legs it accounts for
                                transfer_date
budget_settings (V043)          status (pending|resolved)
  id PK (always true)
  monthly_income
  -- single row; none = 0


dismissed_transfer_suggestions    confirmed_transfer_patterns
  id PK                             id PK
  source_transaction_id FK          source_product_id FK
  target_transaction_id FK            -- ON DELETE CASCADE
    -- NULL = one-sided; unique     target_product_id FK
    -- (NULLS NOT DISTINCT) pair;   description_prefix
    -- ON DELETE CASCADE              -- normalised; unique triple
  dismissed_at                      created_at


scraper_runs
  id PK
  method       (email|web|http_api|fintself|open_banking; last two on legacy rows)
  institution  (mach|mercadopago|tenpo|banchile|bci_lider|santander|...)
  started_at
  finished_at
  status       (running|success|partial|error|needs_sign_in|skipped)
  transactions_imported
  error_message


exchange_rates (V024)
  id PK
  institution_id FK (cascade)
  product_id FK (cascade; NULL = institution-wide)
  base_currency, quote_currency ('CLP')
  rate NUMERIC(20,8), > 0     -- quote units per 1 base
  source                      -- Spanish UI label
  reported_as_of              -- date the institution prints, if any
  observed_at                 -- last scrape that read it
  UNIQUE (institution_id, COALESCE(product_id, nil uuid),
          base_currency, quote_currency)


exchange_rate_observations (V057)
  same scope and pair columns as exchange_rates
  observed_on                 -- day the rate is valid for
  rate, source, reported_as_of, observed_at
  UNIQUE (institution_id, COALESCE(product_id, nil uuid),
          base_currency, quote_currency, observed_on)


product_prices (V038)
  id PK
  product_id FK (cascade)
  price_date                  -- trading day: the daily bar's UTC date
  price NUMERIC(20,8), > 0    -- closing price per unit
  currency                    -- the product's, when written
  created_at, updated_at      -- updated_at moves only when the price changes
  UNIQUE (product_id, price_date)
```

Automations (V052) fill empty transaction fields in the database itself, so
every writer (the scrapers' DB writer, CSV import, manual entry) gets them
without code of its own. An automation is a list of conditions (description,
amount, direction, currency, product, institution, product kind, date range,
day of month, weekday, location, merchant category code, category; matched `all` or `any`) and actions
(`set_category`, `set_description` into `auto_description`, `set_note`,
`mark_internal_transfer`, `set_location` for a row with no location at all,
`set_merchant_category` for a row with no rubro at all). A
location condition tests the country, city or place name as text, or (V053)
`{op: "near", latitude, longitude, radius_m, label?}`: the haversine distance
from the point to the row's coordinates is at most `radius_m` (50 to 50000; a
row without coordinates never matches; `label` is display only). A
merchant category condition (V055) `{values: ["5812", "group:restaurantes", ...]}`
matches a row whose effective rubro (V060: `transaction_merchant_category()`,
the source's `merchant_category_code`, else `assigned_merchant_category_code`)
is listed, or whose rubro group is listed as a `group:<slug>` token (V059: the
group is stored, never its expansion; a trigger on `automations` refuses an
unknown group); a row with neither code never matches. Conditions see the row
as it was before the pass, so a rubro an automation assigns never feeds one. `set_merchant_category` (V060) takes one known
code (`merchant_category_code_is_known()`: a `merchant_category_codes` row or
3000-3999; triggers on `automations` and `transactions` refuse any other) and
writes only `assigned_merchant_category_code`, on a row with no source code,
no assigned code and no manual choice (`assigned_merchant_category_is_manual`,
set by the manual-edit trigger). A source code filled by a later scrape wins;
the assigned value stays stored, inactive, and recompute keeps it, provenance
included.
`set_location` takes `{name?, city?, country?, latitude?, longitude?}`, the
coordinates both or neither and at least one text or the pin, and writes the
coordinates with the texts under the same `location_automation_id`. A
`BEFORE INSERT` trigger runs `apply_automations()`
on each new row: every field that is still empty (and, for the category, not
`is_manually_categorized`) goes to the highest-ranked matching enabled
automation that sets it (priority desc, oldest, lowest id), and the row records
which automation wrote it in that field's `*_automation_id` column.
`recompute_automations(ids)` resets only fields with provenance and applies
again, so values set by hand survive; a `BEFORE UPDATE` trigger drops a
field's provenance whenever it is changed by hand (and sets `notes_is_manual` /
`internal_transfer_is_manual` / `assigned_merchant_category_is_manual`, which
automations then respect).
`automation_scope(id)` names the rows an edit or delete of one automation can
change. Editing a transaction field automations match on (the web PATCH of
description, amount, date, product, location or assigned rubro) and a scrape that re-keys,
restores or locates a stored row recompute that row. The display description is
`COALESCE(custom_description, auto_description, description)`. Description
conditions match the raw scraped `description`: exact is trimmed,
case-insensitive equality, contains a literal case-insensitive substring. The
scrapers' twin and vanished-row cleanups do not count notes or a transfer flag
an automation set as user edits, but still keep rows linked to a transfer;
recompute never clears the transfer flag of a linked row, and scrapers never
fill a location an automation set. Previews explain each action through
`automation_action_outcomes()` (pending, no_match, outranked, same_value,
overridden_by_custom_description, manual, not_empty, missing_category, and for
`set_merchant_category` source_code and unknown_merchant_category).

Categories nest one level deep (V046): a subcategory's `parent_id` names a
top-level category, and a transaction's single `category_id` may point at
either. The dashboard rolls subcategory rows into their parent wherever spend
is shown per category (`rollUpToParents` in `lib/category-spend`), and a
`categoryId` filter on a parent also matches its subcategories' rows
(`inCategoryScope` in `lib/db/transactions`); filtering on a subcategory
matches only its own rows. Deleting a parent promotes its subcategories to
top-level.

`GET /api/categories/spend` takes `dimension=category|rubro` (default
`category`). With `rubro` the same summaries key the rows by their effective
merchant category code (`effectiveMerchantCategoryCode` in
`lib/db/transactions`, over `transaction_merchant_category()`: the source's
code, else the assigned one, V060) instead of the category: codes roll into their rubro
group (V058) like subcategories into their parent (`split=1` keeps codes
apart), rows without a code form "Sin rubro" (not the "Otros" group), and the
response adds `coverage`, the share of the expense amount with a rubro.
Entries carry a neutral `key` (category id, group slug or code; null for the
entry without one) in both dimensions. `hasRubro`, also in both, says whether
any expense has a rubro: the "Ver por" toggle hides without it.

A `rubro` filter (`lib/rubro-filter`; group slugs, codes or `none`) narrows
this route and `GET /api/transactions` through `inRubroScope` in
`lib/db/transactions`. It groups codes with `merchant_category_group()` like the
rubro dimension, so the list behind a slice has every expense the slice counts.
The list also shows what no slice counts: income, internal transfers and
amounts without a CLP rate.

The detail panels of a category (`/categories?category=`) and of a rubro
(`/expenses/rubros?rubro=`) are one component (`SpendDetail` in
`components/categories/CategoryDetailSheet`), scoped by `categoryId` or `rubro`.
Both scopes keep groups with income alone, so every split adds up to the
panel's net. Crossed entries link to Gastos with both filters, whose list and
chart give the amount shown. The Gastos > Categorías and Rubros tabs share `SpendByMonth`.

Which figure each spending view shows. All of them count pending rows and leave
out deleted ones; all but the product page's monthly flow leave out internal
transfers.

| View | Figure | Currencies | Rows |
|------|--------|------------|------|
| Gastos cards | gross expenses, gross income (`clpTotals`) | CLP rows only, the others counted in a note | loaded so far, every filter, by `scheduled_month` or `from`/`to` |
| Gastos chart | net per entry (`summarizeSpend`) | converted at the current rate | the whole scope, without the search or the filter on what it charts |
| Product and institution card | the same; "Por mes" nets each month apart | the product's own; an institution's converted | its day window, by `transaction_date` |
| Categorías and Rubros tabs, `/categories` | net per entry and month | converted | whole months, by `transaction_date` |
| Inicio | net per entry | converted | month to date, by `transaction_date` |
| Detail panels | gross expenses, gross income and their net | converted | the panel's months, by `transaction_date` |
| Product "Flujo mensual" | gross, internal transfers included | the product's own | the newest 500 rows |

A net total takes off each entry's refunds up to what that entry spent, within
one chart or one month, and never the income of "Sin categoría" ("Sin rubro").
So the total by category, by rubro, over a window and month by month can all
differ, while their gross expenses agree. `spendBreakdown` in
`lib/category-spend` is the one place that goes from a total back to its gross
expenses; `SpendBreakdownNote` shows it on Gastos, its tabs, Inicio and the product and
institution cards.

Category suggestions are computed on demand, with no external service
(`lib/category-suggestions` scores, `lib/category-suggestions-db` queries). The
history is the visible categorized rows grouped by trimmed lowercase
description and category (most recent 5000 groups); descriptions are
normalised (accents, punctuation and every token holding a digit dropped) and
compared on their meaningful tokens (3+ letters, no stopwords). The same
normalised description has similarity 1; otherwise the mean of the Jaccard
index and the overlap coefficient, counted only above 0.5. Each match votes for
its category with similarity x rows; the winner's confidence is its vote share
times its best similarity, shown only at 0.6 or more. Targets are visible rows
with no category and no manual flag. Applying once updates only those rows;
"always" reuses the exact-rule path above. Dismissals (V042,
`dismissed_category_suggestions`) are keyed by normalised description and
suggested category, cascading with the category. When the description finds
nothing, the rubro votes: both the history by rubro and a target group's rubro
read the same effective rubro (`effectiveMerchantCategoryCode`), so an assigned
rubro counts like a reported one.

`exchange_rates` semantics, resolution order and staleness: see
[Exchange rates](#exchange-rates).

## Migrations

| File | Tables |
|---|---|
| `V001__accounts_transactions_categories.sql` | accounts, categories, transactions |
| `V002__budget_configs.sql` | budget_configs, budget_adjustments |
| `V003__wealth_snapshots.sql` | wealth_snapshots |
| `V004__fixed_expenses_income.sql` | fixed_expenses, income_sources, internal_transfers |
| `V005__scraper_runs.sql` | scraper_runs |
| `V006__account_balances.sql` | account_balances |
| `V007__category_rules.sql` | category_rules + seed default categories |
| `V008__scraper_runs_method_institution.sql` | splits `scraper_runs.scraper_name` into `method` + `institution` |
| `V009__users_institutions_products.sql` | users, institutions, accounts (enrollments); old accounts renamed to products (UUIDs preserved); account_balances -> product_balances (history); wealth backfill |
| `V010__retire_legacy_banchile_savings_product.sql` | deletes the legacy BdC savings product V009 created for the wealth backfill (double-counted net worth) |
| `V011__typed_product_attributes_and_snapshots.sql` | products gain attributes/metrics JSONB (details + credit_limit dropped, revolving metrics seeded); uq_products_identity; product_balances -> product_snapshots (adds metrics) |
| `V012__retire_fintual_aggregate_product.sql` | deactivates the summed Fintual product + drops its snapshots (replaced by per-goal products) |
| `V013__retire_banchile_summed_inversiones_products.sql` | deactivates the summed BanChile term_deposit + investment products + drops their snapshots (replaced by per-holding products) |
| `V014__product_slugs.sql` | products gain a create-only `slug`, unique per institution (backfilled from names) |
| `V015__monitors.sql` | monitors |
| `V016__retire_budget_and_income_tables.sql` | drops budget_configs, budget_adjustments, income_sources (the retired Planificacion/Configuracion pages) |
| `V017__bci_lider_transaction_ids_drop_description.sql` | re-keys BCI Lider transactions on date + amount (the description changes once a charge is billed) and collapses the duplicates |
| `V018__banchile_transaction_ids_adopt_operation_id.sql` | prepares BanChile transactions for operation-id keys; the writer re-keys stored rows on the next scrape |
| `V019__transactions_accounting_date.sql` | transactions gain a nullable `accounting_date` (the posting date, where the institution reports one) |
| `V020__buda_drop_crypto_movements_stored_as_clp.sql` | deletes the crypto movements the old Buda scraper truncated and stored as pesos (CLP movements only now) |
| `V021__auto_categorize_transactions.sql` | `category_for_description()` + a BEFORE INSERT trigger on transactions that fills a missing category from category_rules |
| `V022__monitor_adjustments.sql` | monitor_adjustments: dated variaciones that shift a monitor's thresholds until month end |
| `V023__transactions_amount_numeric.sql` | `transactions.amount` integer -> NUMERIC(18, 2) so foreign-currency movements keep their cents; existing values unchanged |
| `V024__exchange_rates.sql` | exchange_rates: the latest scraped rate per institution or product and currency pair |
| `V025__transactions_location.sql` | optional transaction location: name, city, country, a range-checked lat/lng pair, and `location_is_manual`; no backfill |
| `V028__internal_transfer_transaction_links.sql` | internal_transfers gain `from_transaction_id` / `to_transaction_id`: nullable, unique FKs (ON DELETE SET NULL) to the scraped rows a transfer accounts for; no backfill |
| `V029__seed_santander_institution.sql` | seeds the Banco Santander institution row (upsert, so it also fixes a row the writer auto-created) |
| `V030__seed_skipo_institution.sql` | seeds the `skipo` institution (display name, kind, site) |
| `V031__transfer_suggestions.sql` | dismissed_transfer_suggestions (rejected suggestions, null target = one-sided) and confirmed_transfer_patterns (products + description prefix that rank matching suggestions first); new tables only |
| `V032__auto_linked_transfers.sql` | internal_transfers gain `auto_linked` (default false): set on transfers the suggestions confirmed on their own, cleared when the user edits their links |
| `V033__transactions_soft_delete.sql` | transactions gain `deleted_at`: a deleted row with an `external_id` is soft-deleted (keeps its key, so a scrape cannot re-import it), manual rows are hard-deleted (see "Deleting a transaction") |
| `V037__seed_banco_falabella_institution.sql` | seeds the Banco Falabella institution row (upsert, so it also fixes a row the writer auto-created) |
| `V038__product_prices.sql` | product_prices: one daily closing price per product and trading day (the bar's UTC date), upserted by the scrapers and never pruned |
| `V039__stock_product_kind.sql` | admits the `stock` kind in products_kind_check and re-kinds Fintual's stock positions (`external_ref` `stock:%`) from `investment` to `stock`, rewriting the `kind` key of their attributes, metrics and snapshot metrics; goals stay `investment`; `products_stock_ref_kind_check` then rejects any `investment` row with a `stock:` ref, so a scraper still on the old code fails its writes instead of adding twins (stop the scrapers, migrate, restart scrapers and web) |
| `V040__monitor_adjustments_transactions.sql` | monitor_adjustments become links to transactions: deletes the free-form rows, drops `adjustment_date`/`amount`/`description`, adds `transaction_id` (FK, ON DELETE CASCADE, unique per monitor) |
| `V041__category_rule_match_type.sql` | `category_rules.match_type` (`contains` default, or `exact`); `category_for_description()` matches exact rules by trimmed equality and ranks them before contains rules |
| `V042__category_suggestion_dismissals.sql` | dismissed_category_suggestions (normalised description + suggested category, unique pair, cascades with the category); new table only |
| `V043__budget_item_kinds_and_income.sql` | `fixed_expenses.kind` (`fixed` default, `estimated`, `savings`; CHECK), backfilled by name: `Ahorro:` prefix becomes `savings` with the prefix stripped, `Gastos diarios...` becomes `estimated`; `budget_settings`, a single-row table with the monthly income (`monthly_income >= 0`) |
| `V044__transactions_billing_status.sql` | transactions gain `billing_status` (`unbilled` / `billed`, NULL = not reported; CHECK) and `statement_date` (only on billed rows; CHECK); the writer only moves them forward (see "Card billing status"); no backfill |
| `V045__transactions_deleted_by.sql` | transactions gain `deleted_by` (`scraper` when a scraper cleanup soft-deleted the row, NULL when visible or deleted by the user; CHECK): scraper-deleted rows are never adopted and are restored when a scrape lists their key again; scraper logic only, no backfill |
| `V046__category_subcategories.sql` | subcategories one level deep on the existing `categories.parent_id`: index on `parent_id` and a `BEFORE INSERT OR UPDATE OF parent_id` trigger (`trg_categories_one_level`) rejecting a self parent, a parent that is itself a subcategory, and re-parenting a category that has subcategories; no backfill |
| `V048__institution_credentials.sql` | `credential_keys` (the scraper service's single X25519 public key, `key_id` = hex SHA-256 of it) and `institution_credentials` (one HPKE-sealed field per `(institution_slug, field_key)`, with its `scheme` and `key_id`); see "Sealed credentials" |
| `V049__credential_key_ring.sql` | `credential_keys` becomes a key ring: `key_id` primary key, `status` `active`/`retired` (at most one active, partial unique index `credential_keys_one_active`), `created_at`, `retired_at`, `rotation_failed_at`, `rotation_error`; the V048 singleton becomes the active key (`created_at` from its `updated_at`); a trigger lets `institution_credentials` be written only under the active key, locking it FOR SHARE; idempotent |
| `V050__credential_keys_xwing.sql` | `credential_keys` may hold X-Wing keys: V048's `octet_length(public_key) = 32` CHECK becomes `credential_keys_algorithm_public_key_check`, which allows only the two published algorithms and ties each to its length (32 bytes for v1 X25519, 1216 for v2 X-Wing); `institution_credentials.sealed` keeps its 48 to 4096-byte CHECK; idempotent; see "Sealed credentials" |
| `V051__credentials_v2_checks.sql` | `institution_credentials.scheme` takes only the v1 and v2 scheme strings (`institution_credentials_scheme_check`); V048's flat `sealed` CHECK becomes `institution_credentials_scheme_sealed_check`, at most 4096 bytes and at least the scheme's floor (48 for v1, 1136 for v2: the 1120-byte X-Wing enc plus the 16-byte tag); the `credential_keys_activate_only_v2` trigger refuses a key that is not v2 becoming active (insert, re-activation, or rewriting the active row's `key_id`, `public_key` or `algorithm`) but lets an already active v1 key stay active as the same key, record rotation failures and be retired, so an older install still rotates to v2 (a CHECK would fail on that row, and even NOT VALID would refuse its updates); `sync_key` and `reset_active_key` refuse such a key first with a `CredentialKeyError` that says to delete the v1 key file and restart (the service reports `key_unavailable`); idempotent; see "Sealed credentials" |
| `V052__automations.sql` | automations (conditions + actions JSONB, CHECK-validated) replace category_rules and description_aliases; transactions gain `auto_description`, five `*_automation_id` provenance columns (category, description, notes, internal transfer, location), `notes_is_manual` and `internal_transfer_is_manual`; a BEFORE UPDATE trigger clears provenance on manual writes; `apply_automations()` + BEFORE INSERT trigger replace V021's, `recompute_automations()`, `automation_scope()`, `automation_action_outcomes()`; migrates every rule and alias (ids and created_at kept, priorities renumbered by the old ranking) and backfills provenance and `auto_description` so no category or displayed description changes; drops the old tables, functions and trigger; idempotent |
| `V053__automation_location_map.sql` | automations learn coordinates: a location condition can be `{op: "near", latitude, longitude, radius_m 50..50000, label?}` (haversine, `automation_distance_m()`; no coordinates, no match) and `set_location` takes `latitude` + `longitude` (both or neither; a pin alone is enough); replaces the validity, matching, apply, reset, recompute and preview functions so the automation-owned location includes its coordinates; no data changes; idempotent |
| `V054__transaction_original_currency.sql` | transactions gain nullable `original_amount` (NUMERIC(18,2), signed like `amount`) and `original_currency` (ISO 4217 alpha, CHECK `^[A-Z]{3}$`), NULL together or set together (CHECK); any scraper may fill them through `ScrapedTransaction`; a later scrape fills or corrects the pair and one that reports none leaves it; no backfill; idempotent |
| `V057__exchange_rate_observations.sql` | exchange_rate_observations: one exchange rate per institution or product scope, currency pair and day (`reported_as_of`, else the Santiago scrape day), upserted by `upsert_exchange_rate` with the current value; seeded from `exchange_rates`; idempotent |
| `V058__merchant_category_groups.sql` | merchant_category_groups: the standard rubro groups (slug, Spanish name, `#rrggbb` color, lucide icon, unique sort order; Otros last and neutral), fixed reference data never edited from the app; `merchant_category_codes.group_slug` (NOT NULL FK), every listed code mapped by consumer intent from one VALUES list (an unmapped code aborts the migration); `merchant_category_group(mcc)`: the code's group, else `viajes` for 3000-3999, else `otros` for any 4-digit code, NULL for NULL or malformed; `GET /api/merchant-categories` answers `{ groups, codes }` read-only; idempotent |
| `V059__automation_rubro_groups.sql` | the rubro condition's `values` also take `group:<slug>` tokens naming a `merchant_category_groups` row (stored, never expanded); `automation_json_is_list` accepts a code or a well-formed token, a trigger on `automations` refuses an unknown group; `automation_condition_matches` matches the code or `'group:' || merchant_category_group(code)`; no data changes; idempotent |
| `V060__assigned_merchant_category.sql` | transactions gain `assigned_merchant_category_code` (4-digit CHECK, known code only), `assigned_merchant_category_automation_id` (provenance, indexed) and `assigned_merchant_category_is_manual`; `merchant_category_code_is_known()`, `transaction_merchant_category()` (the effective rubro: source code, else assigned) and triggers that refuse an unknown code or a new assigned code on a row with a source code; the rubro condition (codes and V059 groups) matches the effective rubro; automation action `set_merchant_category`; replaces the validity, matching, apply, manual-edit, reset, recompute, scope and preview functions (signatures kept); no data changes; idempotent |
| `V061__csv_import_full_hash_keys.sql` | re-keys `csv_import` transactions from the truncated base64 key to `csv_{sha256(date\|description\|amount)}_{n}`, soft-deleted rows included; the original date is read back from the old key, so an edited date does not matter; a row whose old key no longer matches its content (an edited amount under a short description) keeps it; deletes nothing; idempotent |
| `V062__monitor_adjustment_effective_month.sql` | monitor_adjustments.effective_month: optional month (first day) a variación applies to instead of its transaction's (replaced by V063); idempotent |
| `V063__monitor_adjustment_end_date.sql` | monitor_adjustments.end_date: optional last day a variación applies (null = its transaction's month end); a row with a later `effective_month` now ends that month, one with an earlier month goes back to the default; drops `effective_month`; idempotent |

## Scraper Architecture

Adding an institution? A step-by-step guide (the acquisition technique
ladder, an integration checklist, templates and a personal-data scan) lives in
`.claude/skills/new-institution-scraper/`: start at its `SKILL.md`, which reads
as plain Markdown and also works as a Claude Code skill.

Scrapers are split into **agnostic backends** (how we scrape) and
**institution scrapers** (what we scrape):

```
apps/scrapers/scrapers/
  base.py                  # BaseScraper; re-exports the ScrapedProduct /
                           # ScrapedTransaction / ScrapedExchangeRate /
                           # ScrapedPriceHistory envelopes from product_model
  errors.py                # the standard error taxonomy (ScraperError and kinds)
  backends/
    failure_snapshot.py    # page_location + best-effort Playwright failure snapshots
    email.py               # ImapSession (shared login + NOOP keepalive),
                           # EmailPattern, fetch_transactions_for_pattern
    banchile_web.py        # own BdC Playwright login -> fetch_balances()
    banchile_movements.py  # BdC movements + the shared session -> fetch_session()
    banchile_fx.py         # BdC USD card exchange rate (fetch-only surface)
    bci_lider_web.py       # real Chrome over CDP -> scrape_card() / save_login_session()
    bci_lider_billing.py   # Lider USD rate, last billed period, statement PDFs (in-page API)
    real_chrome.py         # generic real-Chrome plumbing: find, launch, connect, terminate, reclaim orphans
    mercadopago_web.py     # real Chrome over CDP, in-page fetch only -> scrape_account()
    santander_web.py       # headless Santander login + the SPA's JSON -> fetch_session()
    banco_falabella_web.py # headless Banco Falabella login + the rendered DOM -> fetch_session()
    fintual_stocks.py      # Fintual's WalletMovements query + pure ledger parsers (no I/O)
  institutions/
    mach.py  tenpo.py                        -> consume backends/email
    mercadopago.py                           -> mercadopago_web (one CDP drive: tx + balances)
    banchile.py                              -> banchile_movements (one login: tx + balances)
    bci_lider.py                             -> bci_lider_web (one CDP drive: tx + balances)
    santander.py                             -> santander_web (one headless login: tx + balance)
    banco_falabella.py                       -> banco_falabella_web (one headless login: tx + balance)
    fintual.py                               -> fintual_stocks (one web session: tx + balances)
    buda.py  skipo.py                        -> self-contained (HTTP APIs)
```

BanChile drives **one self-contained Playwright session per run** (issue #57,
which folded in #28). `scrape_transactions()` opens it, reads the balances
(`backends/banchile_web.py`: the "Mis Productos" dashboard plus four detail
routes) and the movements (`backends/banchile_movements.py`: the checking
cartola behind its account dialog, and the card's unbilled and billed legs),
and caches the products half for `scrape_products()` to serve. It uses the
`channel="chromium"` new-headless workaround (BdC serves a degraded page to the
default headless shell) and polls for each widget, since they load via later
XHRs. Because transactions and products are independent legs in `run_scraper`,
a session that crashes still leaves the products leg able to open a
balance-only session of its own, through the same session cache (and a
product-scrape crash is swallowed into a run warning, never raised).

Both sessions authenticate through `banchile_web._authenticated_session`, which
caches the web session between runs (issue #28): Playwright's `storage_state` in
`BANCHILE_SESSION_FILE` (default `apps/scrapers/.banchile_session.json`,
`/data` in Compose; written 0600, gitignored). A restored session counts only
after one portal-home navigation renders the checking widget; any miss (no or
corrupt file, restore error, dead session) deletes the file and runs the full
RUT + password login. The state is saved again after the reads to keep rotated
cookies. Verified live: a restored session survives back-to-back runs (every
surface read, movements included, so it's a real authenticated hit even though
`storage_state` carries no sessionStorage) but not an idle gap of several
minutes, where validation reports a miss and the full login runs. So hits are
realistic only shortly after the previous run: a manual refresh shortly after
one, a service restart shortly after one, and the products-leg fallback within
a run. There is deliberately no keepalive between runs (issue #173): bridging a
daily gap would take authenticated traffic around the clock on a portal that
scores bots, to save one login a day. The portal's page also has an idle
countdown of its own, reset only by clicks, that ends in a server-side logout.

The bank throttles full logins, so there's at most one per
`BANCHILE_LOGIN_COOLDOWN_MINUTES` window (default 10, `0` disables) whatever
triggered the run (scheduled, manual, startup or the products-leg fallback). A
cache miss inside the window deletes the file and raises `LoginCooldownError`
instead of calling `_login`, and a run that would certainly need that login (an
attempt in the window and no session file, `login_cooldown_retry_after`) raises
it before launching Chromium. A failed attempt counts too, since a quick retry
is exactly what gets throttled, and nothing retries by itself when the window
ends: after a failed login and a restart inside it, the next automatic run is the
daily job, about 24 h after that start. The message gives the minutes to wait and
says to refresh manually. `LoginCooldownError` is a `RunSkipped`: the
cooldown working as intended, not a bug. `BanChileScraper` logs it as one
warning and both legs raise it, so a run it stopped is recorded as `skipped`.
When the transactions leg was refused, the products leg raises that same
refusal again instead of a balance-only fallback the cooldown would refuse too,
so the run stores one message.

The last attempt is claimed atomically within the process and stored, before the
login starts, as a wall-clock time in `<session file>.last-login` (written like
the session file, 0600), and the newer of the two counts. So the window survives
a service restart, and a `SCRAPER_MODE=once` / `make scrapers-once` run is gated
against the service and the other way around, as long as both use the same
session path (host-dev and Compose don't). There is no lock between processes:
two that claim at the same instant can both log in. A missing, corrupt or
future-dated file means no recent login, and one that can't be written only
costs a warning, so this file never fails a run.

Restarts, not the daily job, caused most BanChile logins, so the service's
startup run skips BanChile when its last `success` run started less than
`BANCHILE_STARTUP_MIN_AGE_HOURS` ago (default 12, `0` disables;
`_startup_skip_reason` in `main.py`). The skip is recorded as a `skipped` run
with its reason. A `partial` or failed run after that success makes it run (a
skip would hide it on the dashboard), and so do a run cut short after it (still
`running`: it may have logged in to a new account without reading it), an account marker of another RUT
(it outlives its session until a login succeeds, so a RUT change shows even
after a run the cooldown refused), an invalid value and any failure of the check. Manual refreshes, the daily job and
`SCRAPER_MODE=once` are not affected. The daily job still counts from the process
start, so after a skipped startup the data can reach 24 h plus that setting
before the next scheduled run.

Five surfaces feed BanChile's typed products: the dashboard (CLP + USD
`checking` — the card row there is a static placeholder, so it's skipped), the
card detail page (CLP "Nacional" + USD "Internacional" `credit_card` metrics:
`available`/`limit`/`owed` from Disponible / Cupo total / Utilizado, plus the
masked `last4` attribute), the línea detail page (`line_of_credit` metrics from
Monto autorizado / Saldo disponible / Monto utilizado), the depósitos a plazo
listing (one `term_deposit` per deposit, identity and figures read from each
card's "VER DETALLE" aside), and the fondos mutuos listing (one `investment`
per fund from the cards, with the "Acerca del fondo" aside enriching the
variation percentages best-effort). Every figure is anchored on a literal
`$`/`USD` label, so a missing/changed layout records nothing rather than a
wrong number. The portal intermittently serves slow pages, so each surface is
read with bounded retries (three attempts with escalating render budgets,
pausing and recovering to the portal home in between); a surface that still
yields nothing becomes a run warning instead of a silent gap. If per-holding
parsing stays unusable on the final attempt, the depósitos/fondos surfaces
fall back to a single summed roll-up per kind (the listing header total),
shaped like the products issue #36 retired; the DB writer keeps the roll-up
and per-holding representations mutually exclusive so neither double-counts.

One more surface reads the rate the bank bills the USD card's debt at
(`banchile_fx.py`, "tipo de cambio"): the "Tipo de cambio" of the international
card payment page, which is neither lib/rates' market reference nor the
observed dollar of the home's indicators. It is fetch-only and runs between the
product and movement surfaces: one in-page script GETs the product selector,
builds the body of the payment page's display call
(`tarjeta-credito-digital/pago/calcular-pago-internacional`) from it and POSTs
it, returning only the rate, its date and a status code, so the customer's
name, RUT and card id never reach Python, logs or warnings. It never routes to
the payment pages or calls a payment endpoint. The rate becomes a
product-scoped `ScrapedExchangeRate` for the USD card, carried on
`BanChileSessionResult.exchange_rates` (not merged into the products); a read
that never yields a usable rate is a failed surface like the others. The
balance-only fallback does not read it.

BanChile is also the only source that reports two dates per movement, so
`transactions` carries both (V019): `transaction_date` is when the movement
occurred (`fecha`, and what every chart is built on) and the nullable
`accounting_date` is when the bank posted it (`fechaContable`). They differ for
most of a typical window. A movement with only a posting date carries it in
both; an occurrence date is never invented. Neither is ever part of a dedup key.

Its card legs also say where a purchase happened, which lands in the optional
location columns (V025): the unbilled leg's `ciudad` and `codigoPaisComercio`
(a country NAME despite the key), the national statement's `ciudad`, and the
USD statement's `ciudadComercio` and `pais`. Values are stored as the portal
spells them (trimmed, not re-cased) and are never identity. The writer inserts
a location with its row and, on a row already stored, only fills NULL location
columns; a location the user set or cleared in the dashboard
(`location_is_manual`) is never touched by a scrape.

Three more surfaces feed its transactions (`banchile_movements.py`, issue #57):
the checking cartola, reached by driving the account-selection dialog that
defaults to the USD account (it opens by itself only until an account is
chosen; the SPA then remembers that account for the browser session and the
route shows its cartola directly, so later drives reopen the dialog with the
"SELECCIONAR OTRA CUENTA" button once that view has settled, and skip the
remembered account's automatic `getCartola`: a payload whose `moneda` or account
is not the drive's is never read); the card's unbilled movements, which the SPA
loads when the card page opens (from home it first waits, bounded, for the
dashboard's checking row: a click on a dashboard still rendering is lost); and
the card's billed statements, the newest two (`BANCHILE_BILLED_STATEMENTS`
raises it, up to 12, for a one-off backfill), every row-bearing section of
each (commissions, interest, taxes and merchant credits live outside
`seccionOperaciones`, with signed amounts), read by replaying the SPA's own statement request with a different
`fechaFacturacion`. Only calls whose body is fully known are composed (the
per-movement `cartola/detalle-glosa` that carries the operation id, spaced and
bounded); everything else is captured from the portal's own traffic, because the
card endpoints take a descriptor whose derivation was never observed. For the
same reason `getCartola` paging is not implemented: a second page cannot be
composed, so a window the bank reports as truncated (`pagina[0].masPaginas`) is
logged as a warning rather than passing unnoticed. All interpretation lives in
pure helpers over raw payload dicts, and the movement surfaces use the same
bounded-retry, non-fatal machinery as the product ones, except that an empty
reading counts as success there: a card with no unbilled charges is not a
failed surface.

The USD products get their movements the same way (issue #79): the unbilled
list mixes both currencies and `origenTransaccion == "INT"` marks the USD rows;
the USD statement (`estadocuenta/internacional/resumen-por-fecha`) is a surface
of its own, and so is the USD checking cartola (issue #82: the same dialog with
USD picked and the account radio found by its "(USD)" label). A customer with
no USD account (no "(USD)" option in the currency list) reads as an empty list
rather than a failed surface, a USD dialog that fails after offering the option
(no "(USD)" radio, Aceptar, the cartola wait) fails only that surface, and
every dialog step logs which one failed and why. The USD cartola's row shape
is pending live verification
(the account observed had no movements), so its amounts are parsed defensively
(numbers or strings, cents kept).
Every movement carries its currency, so the writer resolves the USD product,
and USD amounts keep their cents. Before #79 the unbilled USD charges were
stored on the CLP card as whole "pesos"; each run deletes those leftovers once
their USD rows are stored (`superseded_transactions` ->
`db/writer.py::delete_superseded_transactions`, gated on the keys
`write_transactions` reports as persisted, so a replacement that failed to write deletes
nothing): by their exact old key when it is reproducible, else by date and old
amount (only for a USD statement row whose statement the national leg also read
in that scrape, with both CLP card legs loaded, since the two legs pick their
statements independently), one row per USD charge, only among rows created
before V023 was applied (`_migrations.applied_at`; V023 ships with the fix),
and never a row the user categorised, annotated or paired.

The unbilled card leg has no bank id, so a pending charge the bank re-dates,
re-describes or moves to the other currency comes back under a new key, and a
stale authorization just stops being listed. Two things keep those from
lingering. A billed charge whose same-day adoption finds nothing adopts the
single nearest unbilled (`bch_fp_`, not billed, not deleted) row of the same
product and amount within three days whose description is similar (a shared
merchant token; processor prefixes and generic words do not count)
(`db/writer.py::_nearby_card_sibling`). And each run the scraper names the
windows it listed in full (`vanished_windows`, per currency: only when the
unbilled list loaded and was not empty, that currency's statement loaded with
every closing date confirmed, and its newest summary is not past the next
closing date it prints, which it must print): after the newest statement every unbilled or
unreported `bch_fp_` row the scrape no longer carries is soft-deleted, and
between the oldest and newest statement read only the ones still `unbilled`
(`db/writer.py::soft_delete_vanished_transactions`, run only when every
transaction of the scrape was written), marked `deleted_by = 'scraper'`
(V045): such a row is never adopted onto another movement's key, and a scrape
that lists its key again restores it, while a row the user deleted stays
deleted. A row the user edited (category,
notes, custom description, location, transfer flag or link, monitor
adjustment) is left in place, and a window with more than 20 candidates is
skipped as a likely partial listing.

Card billing (V044, see "Card billing status"): a movement of the unbilled leg
is reported `unbilled`, one of a statement `billed`, with the statement's
`fechaFacturacion` as its `statement_date`, except a later installment
("03/12" in `cuotas`), which an earlier statement billed first and so is billed
with no date. Each statement leg parses the
statements it read oldest first, so a movement printed on two of them (an
installment) reaches the writer with the statement that billed it first, and
a statement whose `resumen` names another closing date than the one it was
requested for (a replay answered with another period) tags none of its rows.
The statement payload it already captures also carries a `resumen` (closing, next
closing and due dates, billed amount, minimum payment, the latter null on the
USD statement): the newest one of each currency fills that card's
`CreditCardMetrics` statement fields and its `statement_day` / `due_day`
attributes. The balance-only fallback reads no statement, so its cards carry
none of these.

BCI Lider (Tarjeta Lider Bci, the retailcard.cl card co-branded by BCI) has no
open-banking API for individuals and isn't covered by `fintself`, and its login
sits behind a Cloudflare Turnstile that passes invisibly only for a *genuine*
browser: a Playwright-launched Chromium (headless or headed) gets an unsolvable
interactive "Verifique que es un ser humano" check, and a captured session doesn't
survive headless reuse (the auth token lives in tab-scoped sessionStorage and
Cloudflare rebinds on a fresh browser). So both sign-in and scraping drive a *real*
Chrome over CDP: an ordinary Chrome on a debug port (launched through
`backends/real_chrome.py`, not a Playwright browser), driven to autofill the RUT +
clave and submit once Turnstile clears (invisibly, or after the human ticks the
check, which we never do).
By default `scrape_card` runs *managed*: it launches a headed Chrome off-screen (with
a visible-window fallback so it doesn't flash on the desktop), signs in, scrapes,
and closes it, so scheduled runs are fully unattended (needs a machine with a
display: Cloudflare blocks headless). The close goes through CDP `Browser.close`
first (the shared `terminate_chrome`), so the profile's cookies reach disk
before any SIGTERM fallback. Setting `LIDER_BCI_CDP_URL` switches to *reuse*
mode, driving a long-running Chrome from `make bci-lider-login` instead.
Its managed Chrome has no pidfile yet, so one orphaned by a killed service
still blocks later runs until it is closed by hand; that arrives when BCI
Lider moves onto `backends/real_chrome.py`.
Either way it reuses an already-signed-in tab or re-logs-in via autofill, and
nothing is read from a tab of another account than `LIDER_BCI_RUT`: the
managed profile carries a `session_account` marker and is deleted before
launch when it is not this RUT's (a changed RUT, or a profile from before
markers), and a tab the run did not sign in itself must show this RUT as the
portal's sessionStorage `user` (compared inside the page, the id never reaches
Python; an id equal to the RUT's bare digits counts only when its own last
digit is not a valid mod-11 check digit, since it could otherwise be another
account's full RUT). A mismatch in managed mode (`BciLiderAccountMismatch`) resets the
profile once Chrome exits and the visible retry signs in on a fresh one; in
reuse mode, whose Chrome is the user's and never wiped, it raises
`BciLiderSignInRequired` asking for a sign-out and `make bci-lider-login`. A mismatch right
after the run signed in with the RUT is taken as a changed id format
(`BciLiderAccountFormatError`): logged, never retried, no profile reset and no
second clave. A
portal that stays signed out (the autofill times out with the login form still showing,
or a read bounces to /login after the retry) raises `BciLiderSignInRequired`, so
the run is `needs_sign_in` and the message asks for `make bci-lider-login` plus
`LIDER_BCI_CDP_URL` (a managed run would otherwise collide with that Chrome's
port). A clave the portal rejected off-screen is never resent by the visible
retry, and a retry that dies otherwise keeps the run `needs_sign_in`.
Everything else stays a plain `BciLiderSessionError`, an `error` run: an
unreachable or exited Chrome, a busy debug port, and a `/login` page that never
showed its form (portal down or slow). Both legs share one
drive per cycle: `scrape_transactions` opens it and caches the result for
`scrape_products` (a session error is re-raised, never retried). The "Mi Tarjeta
-> Saldos" page yields the CLP "Nacional" and USD "Internacional" `credit_card`
metrics (`available`/`limit`/`owed` from Disponible / Autorizado / Utilizado,
plus the masked `last4` and card-name attributes), and the "Movimientos" page
yields the Nacionales (CLP) charges, paged. Figures are anchored on their
`$`/`US$` labels (a drift records nothing rather than a wrong number), and USD
balances convert to CLP via lib/rates' multi-currency FX. The charges come from
both period views, the default "Por facturar" and then "Último periodo
facturado", and each is reported `unbilled` or `billed` by its view (V044),
with no statement date (the view prints none). A view only tags its rows when
its radio reads as checked after the switch and, for the billed view, once its
table shows a row the "Por facturar" read did not see (polled, bounded), so
a click that did not switch the view or a table that did not re-render tags
nothing as billed; a charge seen in both views (its description
rewritten on billing, the key the same) is written once, billed.

After the movements, `backends/bci_lider_billing.py` runs one in-page script
on the signed-in tab that GETs the portal's own read-only API
(api-ssff.retailcard.cl, with the bearer token the SPA keeps in sessionStorage;
the customer id and token never leave the page): `getTipoCambio` (the dollar
the card applies, "Valor del dólar hoy" and its "Ver dólar histórico" table)
becomes the USD card's product-scoped `exchange_rates` row (newest day only;
the ~30-day history is not stored); `currentBilling` gives the last billed
period's due date, "Total a pagar" (`billed_amount`) and minimum payment; and
`informacionPeriodo` + `estadoCuentaPDF` give the listed statements (8 months)
as PDFs, read with pypdf's layout text. A statement's closing date is the last
day of its "Período Facturado", the day before the portal's "Fecha de
facturación", and fills `statement_date` / `next_statement_date` on the CLP
card. Every movement a statement lists is billed on it: a scraped charge
carries that `statement_date`, and `billed_statements()` hands each
statement's keys to `run_scraper`, whose `mark_billed_statements` moves the
stored rows of older cycles forward the same way (`_billing_fill`, oldest
statement first; it never inserts). A statement row that the bank re-dated
from the movements list keys differently and stays unmarked. A statement
row also prints the charge's place (the city, sometimes a two-letter country
code) before its date: a scraped charge the statement lists carries it as its
`location` (city and country), which the writer only puts into NULL columns;
the description and the key are untouched, so stored rows keep their
`external_id`. The matching statement's "Monto Pagado Período Anterior" fills
the CLP card's `payments` metric (the portal has no such figure). The payment
gateway (pasarelapagos.retailcard.cl) is never opened: its "Facturado
pendiente" needs the payment hand-off, and the dashboard derives the same
figure (billed amount minus payments since the closing).

Mercado Pago (Chile) has no official API a personal account can use for its
balance (the balance endpoint is missing from the Chilean reference and is
reported to refuse personal tokens; the Reports API may carry the ledger, but
that is unverified and it covers neither the savings pots nor crypto), no
library or aggregator covers it, and its login cannot be automated (a
reCAPTCHA on the e-mail step, a step-up on the password step). So a human
signs in once, in a real Chrome on a dedicated persistent profile
(`make mercadopago-login`: a visible window, nothing typed by the code, closed
once the balance page reads, the persistent `ssid` login cookie is in Chrome's
jar, and the profile's cookie store on disk holds a persistent `ssid` created
or last updated since the login started and not expired (the update time
counts because Chrome keeps the old creation time when a cookie is set again
with the same value, as a re-run on a still signed-in profile may; read from
a copy that is discarded if the files change while copied; the disk wait gets at least 60 s); then
closed through CDP `Browser.close` and a copy of the disk store checked again,
retried for about 10 s while Chrome's network service lets go of it. A
balance read alone can pass while only session cookies hold the session, and
a cookie in the jar is not yet on disk: Chromium writes the store in batches,
and the jar-only version failed live when a SIGTERM close seconds later left
no login cookie on disk), and `backends/mercadopago_web.py` drives that
Chrome over CDP. By default `scrape_account` runs *managed*: it launches
Chrome off-screen on the profile, reads and terminates it (needs a machine
with a display); `MERCADOPAGO_CDP_URL` switches to *reuse*, attaching to a
Chrome that is already running with a signed-in tab and leaving it running.
The generic real-Chrome plumbing (find the binary, launch, connect, find a
tab, terminate) is `backends/real_chrome.py`, shared with BCI Lider. Each
managed Mercado Pago launch writes a pidfile inside the profile
(`el-chanchito-managed-chrome.json`: pid, port, owner pid, profile, launch
time) and the `finally` that terminates Chrome clears it once Chrome has
stopped. If the service is killed before that `finally`, the next launch
calls `real_chrome.reclaim_orphaned_chrome` first (up to about 20 s). A
Chrome whose launching process is alive and still its parent (an open
sign-in window, say) is not an orphan and is left running. Otherwise it
terminates the recorded pid (browser SIGTERM, then the group) only when its
command line still carries the exact recorded debug-port and profile
arguments and it still leads its own process group; a zombie counts as
gone. Anything else kills nothing and drops the stale record, except a
command line that cannot be read, which keeps it for the next run. The
busy-port check stays after it.

The session is read under a fetch-only contract: the tab opens on
`/banking/balance` and is never navigated, and the data comes from
same-origin `fetch()` calls made inside it with `credentials: 'include'` and
`redirect: 'manual'`. The in-page script refuses any host but
`www.mercadopago.cl` and can fetch only three server-rendered pages, whose
data sits in an inline script as `_n.ctx.r={...}` followed by more
JavaScript (one JSON value is decoded from the marker on, then
`appProps.pageProps`): `/banking/balance` (the wallet balance),
`/savings/hub` (the savings pots) and
`/banking/balance/movements?limit=100&page=N` (the wallet ledger). `/home` is
never fetched or opened (it redirects through the auth gateway), and a
redirect is never followed: it means the session is gone, so the run raises
a "run make mercadopago-login" error and nothing is retried. In managed mode,
when the session is lost before or at the balance page, that error also
writes `<profile>.needs-sign-in` (an ISO UTC time, 0600, via
`scrapers/sign_in_marker.py`); a loss on the pots or ledger page fails the run
the same way but writes nothing, since the login checks the balance page only.
While the marker exists a run raises `MercadoPagoSignInPending` (a session
error, so a `SignInRequired`, logged as a one-line warning) before launching
Chrome, so it still finishes a `needs_sign_in` run row. Only a successful
`make mercadopago-login` (or deleting the file) clears it; reuse mode ignores
it. The balance page is the session probe: nothing else is fetched when it fails. Only a redirect, a
401/403 or a tab off the portal count as a lost session; a balance page
that answers without a readable balance (a changed page, a widget that did
not load) is a plain error that asks nobody to sign in. Once the balance
reads, a pots or ledger page that fails, or ledger rows that cannot be read,
are warnings and the run ends `partial`.

Finding the tab starts with Chrome's own target list (`/json/list`, plain
HTTP on the debug port), because it shows the tab with its real URL from the
start, while a CDP connection made during the load holds the tab with an
empty URL and never learns the real one. So the target list decides, and
Playwright attaches only when it shows a tab on the portal. A tab on another
site and none on the portal, on two looks in a row, is the lost session: no
Playwright connection is made at all, so automation never attaches to the
sign-in pages. A tab on the portal is attached to with a fresh connection;
one that only shows the empty URL is dropped and, after a growing pause,
another is made, for up to 90 seconds in managed mode (20 in reuse mode), and
the read runs on the connection that shows the tab. A page that is listed but
never attached to, or no tab at all, ends as a plain error that says which
(in reuse mode: open the balance page in that Chrome). `make
mercadopago-login` looks the same way, so nothing is attached while the human
is on the sign-in site. Teardown (managed runs and the login) first asks
Chrome to quit through CDP `Browser.close`, the orderly shutdown that writes
the cookie store, then, if it is still running, sends SIGTERM to the browser
process alone before touching its process group, so the child that owns the
cookie store can write it.

Both legs share one drive per cycle: `scrape_transactions` opens it and
caches the result for `scrape_products` (an error is re-raised, never
retried). The products leg emits the singleton
CLP `wallet` with its balance and one CLP `savings` product per pot
(`external_ref` `mp_pot_<uuid>`, named after the pot). Both carry the yield
the pages report as metrics: the wallet its yearly rate (`annual_rate_pct`,
from the balance page's "... al X% anual" subtitle) and its gain of the last
12 months (`profit_12m`), each pot the savings hub's shared rate while the hub
flags the pots as invested. Per-pot gain is not read: the pot page computes it
in the browser, and its server-side `investment.profit` stays 0. A missing or unreadable rate or gain
is left empty and never fails the run. When the pots page
was read in full (success status, no pot skipped), it also declares the pots
as a complete listing (`VanishedProductScope`): once every product of the leg
is written, `run_scraper` calls `db/writer.py::retire_vanished_products`.
An active stored pot the listing lacks is first only stamped
`vanished_pending_since` (one missed listing may be a glitch); the next
complete listing that still lacks it deactivates it, writes a zero-balance
snapshot (history kept, net worth stops counting it) and swaps the pending
stamp for `retired_by_scraper` / `retired_by_scraper_at`. The counts join
the run's `scraper_runs.error_message` as `retired:` / `pending:` notes,
which never change its status (a clean run stays `success`; the dashboard
expands any finished run with a message). `upsert_product` locks the row,
clears the stamps whenever it sees the pot (frozen ones included) and
reactivates only a pot carrying `retired_by_scraper`; one the user
deactivated (no stamp) stays frozen. The product PATCH in
`apps/web/src/lib/management.ts` drops all three keys whenever it changes
`isActive`, so a hand deactivation is never undone by a scrape and a hand
reactivation starts clean. A failed or partial pots read declares nothing,
so it neither advances nor clears a pending stamp. The transactions leg
emits the ledger rows on the wallet (the newest
`MERCADOPAGO_MOVEMENT_PAGES` pages of 100, default 1; 0 reads every page,
capped at 50), with the ledger's sign (negative is money out) and its UTC
timestamp converted to an America/Santiago date; daily yield and cashback
rows are ordinary income rows. This ledger is the only source: `/activities`
also lists purchases paid with other cards where Mercado Pago was only the
gateway, and `/banking/movements` is a seller-style report that splits one
operation into several rows. Not covered: crypto (Meli Dólar, Bitcoin: on
the web only on `/home`, and the units only in the mobile app) and movements
of the pots (the web shows none, so no `savings` transaction is ever
emitted).

Every Playwright call that takes a timeout gets one (the connection and each
in-page fetch) and the reads share a time budget. Copying a fetch's result
out of the page takes none, so a watchdog ends an overrunning drive (managed
mode terminates its Chrome; reuse mode kills the Playwright driver and leaves
the user's Chrome running), and in either mode the run gives up on a drive
that does not finish in time. A call that fails because the tab or its
connection is gone (a crashed driver, a closed tab or Chrome) stops the read
there rather than carrying on to the next page; Playwright is held at 1.64 or
later because older sync calls spin forever on a dead driver. A managed Chrome
orphaned by a killed service is reclaimed on the next run through its pidfile
(see above). The e-mail leg this replaced read transactions only,
heuristically, and also captured purchases where Mercado Pago was just the
gateway; the rows it stored are not removed (see "Deduplication").

Verified live, in managed mode with an off-screen Chrome on a real signed-in
profile: a whole run end to end (launch, reattaching until the tab shows,
both legs, teardown), with the in-page read working under the portal's
content security policy; the ref-less CLP wallet and a `savings` pot with
its ref and name, both balances equal to what the account shows; the ledger
read as the default single page and as the whole history (several pages),
without duplicates or skipped rows, in whole CLP amounts, every row with its
`scheduled_month`, and as many rows as the page reports in total;
`movement_id` unchanged across separate Chrome launches of one signed-in
profile; the session surviving repeated launch and SIGTERM teardown cycles;
the empty-URL stale connection, which reattaching resolves; and a fresh
sign-in on a new profile whose login cookie was already lasting surviving a
SIGTERM close and relaunch (an earlier sign-in, closed before `ssid` was set,
was lost); and the jar-only login failing (the persistent `ssid` was in the
jar, a SIGTERM close seconds later left none on disk and the relaunch was
signed out); and the current login on a new profile (a human sign-in, the
disk wait, the CDP close and the disk recheck; two managed relaunches then read
balance, pots and movements, each closed through CDP with no signal fallback).
Not verified live: where the portal lands the tab after a sign-in; `movement_id` across separate sign-ins; how a
lost session presents (a tab bounced off the portal or a redirect on the fetch: both are handled, neither was observed);
how long a sign-in lasts; which ledger rows are movements between the user's
own products (none is flagged `internal_transfer`); and reuse mode against a
live Chrome.

Banco Santander has no API for individuals (Chile's Open Finance system is not
operating yet), `fintself` reads its rendered DOM without movement ids, and its
login runs behind Akamai's edge with BioCatch behavioural telemetry, so a plain
HTTP client only gets the block page. The scraper therefore logs in with a
headless Playwright Chromium (`backends/santander_web.py`), typing the RUT and
clave into the login iframe, and reads only the JSON the private SPA loads for
itself, captured by a response listener: `cruceProductosOnline` (fired by the
dashboard) for the products, and the open-banking transactions API (fired when
the vista's card is clicked) for the movements, taken only from a response
whose request named the vista's own account id. If that click yields nothing,
the transactions call is replayed once from inside the page with the headers
the SPA sent in the same session, or the run is recorded as partial. Only the
CLP cuenta vista is modelled: a singleton `vista` product (`balance` from
`MONTODISPONIBLE`, read as implied cents) that receives every movement; other
products in the list are ignored. One login feeds both legs per cycle, the way
BCI Lider caches its drive. The edge's block page, a step-up (second factor)
prompt or a login error raises a typed error that is never retried, and every
wait polls for a specific response or element (never `networkidle`, which
BioCatch's telemetry keeps from firing). The scraper does not try to evade
BioCatch's automation detection: if Santander starts blocking the headless
login, the run fails and says so.

Banco Falabella has no API for individuals, and its private site's data BFF
(`/movement-cc/*`) encrypts request bodies client-side (RSA + AES), so a plain
HTTP client cannot ask it for anything. The scraper therefore logs in with a
headless Playwright Chromium (`backends/banco_falabella_web.py`): it clicks "Mi
Cuenta", types the RUT and six-digit clave into the slide-over (no second
factor), and reads the figures from the rendered DOM. Three CLP products are
modelled, each a singleton (no `external_ref`) of its own kind, so the writer
never confuses them and the card keeps the row it had when it was the only
one: a CMR Mastercard `credit_card`, a cuenta corriente `checking` and a línea
de crédito `line_of_credit`. Card balances (`available`/`limit`/`owed`, plus
the masked `last4` and brand) come from the dashboard product card, anchored on
the "Cupo de compras / utilizado / disponible" labels so the Avance cash-advance line is
never read as a balance. Movements come from the card-detail `<credit-card-movements>`
web component (shadow DOM): the unbilled "Ultimos movimientos" tab and the
current billed "Movimientos facturados" statement. Older statements (the tab's
month select) are not iterated yet; a daily run already sees each movement while
it is unbilled and again while it is the current statement. Each purchase is
emitted once at its full "Monto total" (not one row per installment). The tab a
row was read from is its billing status (V044); a purchase seen on both tabs
keeps its billed copy, and billed rows other than a later installment ("03/12",
first billed on an earlier statement) carry the statement's closing date, the
showing option of the tab's month select ("Elige el mes de facturación", whose
option text matched the tab's "Fecha de facturación" live). The card's
`CreditCardMetrics` statement fields come from the labelled figures the tabs
print outside the table (`statement_from_texts`): the billed tab's "Fecha de
facturación" (only used when the select shows none; if the two disagree the
tab is taken as mid-render and nothing is kept), "Monto facturado", "Fecha de
vencimiento" and "Pago mínimo", and the unbilled tab's "Próxima facturación"
(kept only when after the closing date). The closing and due dates are the one
source of `statement_day` / `due_day`; a figure that is missing or does not
parse stays None. The
gotchas handled: a post-login marketing modal whose backdrop intercepts clicks
(dismissed first), components that render a moment after the page (each read
waits for its content), an idle-timeout modal ("Tu sesion expirara") that logs
the session out if its "Continuar" button is not clicked, and a flaky movements
BFF that often 500s, read with bounded retries (a "Reintentar" click between
tries) and reported as partial coverage when a surface never loads. The
component draws the same header-only table while a load runs, after it failed
and when the tab is truly empty, so the scraper watches the `/movement-cc/*`
calls on the wire: a tab only counts as empty after its `/movements` call
answered 2xx, with no "Reintentar" showing, and the header-only table or "no
movements" message held for a few polls. Every read stays inside the movements
component and its visible tab. The checking account and the línea come off
their own dashboard cards (`app-accounts` / `app-agreements`): "Saldo
disponible" / "Saldo contable" for the account, "Cupo autorizado" / "Saldo
utilizado" / "Saldo disponible" for the línea. After the card, the scraper
reloads the dashboard and opens each detail, a legacy server-rendered view in
the light DOM: the account's default "Ultimos movimientos" table (Cargo is money
out, Abono money in) and the línea's "Tasa diaria", kept as quoted in
`daily_interest_rate_pct`. The línea's own movements are not read (their view
failed live, and its draws reach the checking account anyway). A detail that
does not load is a partial-coverage warning that never costs the card's
surfaces. One login feeds both legs per cycle, the way
Santander and BCI Lider cache their drive, and every wait is bounded (never
`networkidle`).

Buda reads two signed REST surfaces (issue #3). Balances cover every wallet:
one `crypto` product per currency, `units` kept fractional. Transactions cover
**CLP deposits and withdrawals only**, minus annulled or rejected ones, paged
through `meta.total_pages` (capped at 20 pages of 50 per direction, with a
warning past that). `created_at` is a UTC timestamp, converted to an
America/Santiago date that also sets `scheduled_month`. Crypto movements
are deliberately not imported: `transactions.amount` keeps two decimals (too
few for crypto units), and a crypto movement has no CLP amount unless it is
priced at its date, which would
need a historical price source. Crypto value history comes from the balance
snapshots instead, converted at lib/rates' current tickers like every other
crypto figure. A non-CLP amount that still reaches the parser is skipped with a
warning, never truncated. Every Buda `ScrapedTransaction` carries
`currency="CLP"` and the same `crypto` kind as the balances, so CLP movements
attach to the CLP balance product. That product stays `crypto` rather than
`wallet`: re-kinding it would change its identity and metrics shape (`units` to
`balance`) under its snapshot history and any monitor bound to it, and a CLP
`units` figure already converts 1:1. V020 deleted the crypto movements the old
scraper had truncated and stored on it as pesos.

Skipo reads its official REST API (`api.skipo.com/v2`) with a personal
read-only key sent as a bearer token; every call is a GET. The products leg
classifies symbols through the asset catalog and reads the balances: CLP
becomes the singleton `wallet` product (reported even at zero), each
crypto or stablecoin row one `crypto` product per symbol, like Buda, also at
zero units so a sold-out coin stops counting (a coin the response leaves out
can't be zeroed; an "absent means zero" writer rule is a follow-up shared
with Buda). Fiat other than CLP, tokenized stocks and unclassified symbols
are left out and counted in a run warning. Each held coin is priced with
`/v2/markets/{SYMBOL}-CLP/price?side=SELL` (the price a holding would
liquidate at), which becomes an institution-wide `ScrapedExchangeRate` dated
by its `pricedAt`; a coin without a CLP market or a readable price only gets
a counted warning. The transactions leg reads only the CLP ledger, which
without a date range returns the whole history newest first, paged (capped
at 50 pages of 100): DEPOSIT and BUY (a coin sold for pesos) are
money in, WITHDRAWAL and SELL (pesos spent on a coin) money out. Coin ledgers
are skipped for Buda's reason. A 401 or 403 fails the leg with the HTTP status
and the API's problem code, never the key.

Fintual reads the website's own backend with a cached web session (see "Fintual
sign-in" in USAGE.md). `GET /api/goals` gives one CLP `investment` product per
goal (`external_ref` = goal id). The stock brokerage ("Acciones") comes from
`POST /gql/`: `StocksPortfolio` lists the USD cash wallet and the positions,
and one `StocksDetails` query batches every position's totals and profile under
index aliases. Prices come from `GET /stocks-pricing-cl/current-prices`, which
checks a per-service JWT cookie: on a 401 the scraper mints it with
`POST /auth/jwt` and retries once, as the web app does. Each position becomes a
USD `stock` product (`external_ref` `stock:<asset id>`; ticker, description
and tags as attributes; nav, net invested, profit, units, price, average cost,
unrealized and realized profit and dividends as metrics, by the web app's
formulas), shown in the institution's own "Acciones" table, and the cash a USD
`wallet`. A sold-out position drops to nav 0 and
stops counting, for as long as Fintual keeps listing zero-share positions; a
held one without a price or totals is skipped with a counted warning. The
stocks are an isolated part of the same run: a failure there keeps the goals
and records the run as `partial` (a failure on the positions' own requests
keeps the wallet too). An account that never opened the brokerage (nothing
resolves and GraphQL reports no error) gets no stock products, no movements
and no warning; nothing resolving next to a GraphQL error fails the leg (the
movements are still read).

A refresh (on a 401, or from the keepalive below) first calls the endpoint the
web app itself refreshes through after a 401, `POST /abff/auth/refresh`,
mimicked exactly: no body but an explicit `Content-Length: 0` (Cloudflare
refuses a POST without one), the app's Origin and Referer, and the cookies.
A 2xx is a refresh; a 401 that names `no_session` or `invalid_session` is a
dead session and ends there (a second path could spend a rotated token
again); anything else falls back to the server-rendered `GET /app/goals`. A
429/5xx or network error fails the run as transient: the POST is sent once,
never retried (a retry could spend a rotated token twice), and the cache
stays for the next keepalive or run. Each refresh logs
which path refreshed. The path was chosen to match the web app; whether it
changes how long the server honors the refresh token is still unverified
live. Expired cookies are dropped from the jar before a refresh, so a token
past its expiry is never sent along.

The session cache keeps every cookie with its attributes (domain, path,
expiry, Secure, HttpOnly). A file from before that, a bare name -> value map,
still loads onto `fintual.cl`, minus `monolith_token` and the service JWTs
(`stocks-pricing_service_jwt`, `intracom_service_jwt`): they live only
minutes and that format kept no expiry for them. The server rejects an idle refresh token after
several hours, well before the cookie's Max-Age, so the 6h runs alone would
often find it dead and need a 2FA sign-in. A separate `fintual_keepalive`
scheduler job (every `FINTUAL_KEEPALIVE_HOURS`, default 2, never under 0.25,
0 disables it; only while Fintual is enabled) runs
`FintualScraper.keepalive()`: the same refresh, under the run's
session lock, saving the rotated cookies. It records no scraper run and never
signs in: with no session, a dead one or the `.login-failed` marker it only
logs, leaving the next run to sign in, and a 429/5xx or network error is
logged and dropped. It skips while a run or a dashboard sign-in holds Fintual,
and it does not claim Fintual itself (a manual refresh then would be dropped).
A dashboard sign-in uses its own scraper instance, so the keepalive compares
the cache file's mtime before saving: if a sign-in saved a session while the
refresh was in flight, that session is kept and the refreshed cookies are
dropped (logged by name). Every refresh logs at INFO whether
`auth_refresh_token` actually rotated. A sign-in sends the cached cookies
other than the session's own tokens, so a trusted-device cookie (if Fintual
sets one) can spare the code; if `initiate_login` refuses them, it is retried
once with an empty jar (a refusal mails no code), and only a failed clean
retry counts as a failed sign-in. At DEBUG the scraper logs each cookie's
name, domain and expiry (never its value) after a sign-in and after a refresh.

The keepalive is a mitigation, not the root fix: live recon showed that a
browser kept signed in for long never calls the refresh endpoint; it renews
through `POST /auth/jwt`, backed by an HttpOnly credential the scraper does
not capture. Reproducing that is the lasting fix.

Fintual's transactions are the USD wallet's ledger, from one `WalletMovements`
query on `POST /gql/` (`backends/fintual_stocks.py` holds the query text and
the pure parsers), paged 50 at a time until a page where every list is empty
(the offset moves by the longest list returned, never more than the page size;
40 pages at most, then a warning). Every movement is a row on the USD `wallet`;
buys, sells, dividends and cash mergers also get a mirror row on the stock's
`stock` product, named by `product_external_ref` `stock:<asset id>`. A buy
is money out of the wallet and into the stock, and both rows are flagged
internal transfers, as are deposits from a bank; a dividend is income once, on
the stock; cash interest and compensations are income and fees expenses. Dates
are the day the wallet changed, in America/Santiago. Pending movements wait
until executed (the query has no state field, so a deposit, withdrawal or order
declared over a week ago and never executed is taken as cancelled and left out
without blocking the balance check); divestments, rows in another currency and
unreadable rows are skipped with counted warnings (the row shapes come from
Fintual's query text, and not all of them are verified against live data
yet). The full ledger is read every run and the writer skips what it has; a
new stock's rows wait one run for its product. Both legs share
one session drive per run: the transactions leg runs it first and caches it for
the products leg. A movements failure is a warning that costs the movements
only. When the ledger is complete and nothing was pending or skipped, it must
add up to the wallet's balance to the cent, or the run warns (no amounts). A
stock the positions list no longer has gets a zero-valued product when the
ledger shows it left through a sale or a cash merger (deposited = buys - sells,
profit and realized profit = sells - buys). One that left through a non-cash event (a share-only
merger, a spinoff, shares moved out by ACAT) has no cash leg, so it is skipped
rather than booked as a loss, and its product keeps its last values; an empty
positions list next to stocks bought and never sold zeroes nothing that run and
warns. On a fresh database, deploy the stock products and let one Fintual run
finish before deploying the movements: the transactions leg writes first, so a
wallet row would create the USD wallet under the generic slug
`fintual-wallet-usd` (the products write corrects its name; slugs are
create-only).

Every run also reads, after the movements, for each stock still held that got
a product, the last 365 days of daily closes from
`GET /stocks-pricing-cl/historical-prices` (`timeframe=1Day`, `limit=400`:
the limit counts bars forward from `start`; one symbol per call, at most 30
stocks, in turn), through the same 401 -> `POST /auth/jwt` -> retry-once path
as the current prices (the service cookie lives 180 s, so a stale one is just
minted again). Each becomes a `ScrapedPriceHistory` on the stock's product
(named with `stock_ref`), dated by the bar's UTC date. The window is a
stateless trailing year: a cursor would save no request, and the upsert skips
unchanged days. A bar without a positive price or a readable time is dropped;
a stock whose history fails is counted into one warning (no tickers). A
failure no other stock would escape (a transport error or timeout, a refused
or failed token mint, a 429/5xx after the retries) stops the loop, and the
stocks not read yet count as failed. The whole step has a 120 s budget, since
it holds the session lock; running over it keeps the series already read and
counts the rest as not read, and any other failure of the step is one warning
that costs nothing else.

**Balance conventions & net worth** are registry-driven: each kind's `role`
(asset/liability/none) and `balance_convention` (value/available/owed/units)
live in `packages/product-model` — see `packages/product-model/PRODUCTS.md`
for the per-kind field matrix — and `web/src/lib/networth.ts` just reads the
generated `KIND_INFO`. `products.current_balance` holds the kind's headline
metric (asset value/nav, *available* cupo for cards and líneas, amount *owed*
for loans, crypto *units*). Debt derivation prefers the institution-reported
`metrics.owed` (BanChile's Utilizado), falls back to `limit − available` when
the same observation carries both, uses `abs(balance)` only for kinds whose
convention *is* owed (loan/mortgage), and otherwise contributes zero — a card
with no metrics never guesses debt. `debit_card` counts nowhere — its money
lives in the parent `checking`. Everything is converted to CLP before summing
patrimonio/deuda.

**Wealth series** (`web/src/lib/wealth.ts`, served by `/api/wealth`): legacy
`wealth_snapshots` totals are authoritative up to their last date; after it,
every local day with product observations becomes a computed point, carrying
each product's latest snapshot forward. `POST /api/wealth` only backdates, and
a backdated snapshot must never hide a computed point: it must be dated before
today and before the derived series starts, i.e. the first real observation
after the latest legacy date (`409` otherwise). Dates inside legacy history
are always accepted (`409` if already taken). Observations on or before the
latest legacy date (e.g. pre-migration scraper rows) are hidden by legacy
totals anyway, and the V009 backfill rows (`source = 'wealth_snapshot'`, the
three legacy component columns decomposed into per-product rows on legacy
dates) never count as observations, so deleting the last legacy row and
posting it again still works. The informational Fintual column sums the CLP
goals only; Fintual's USD stock products count in patrimonio alone.

**Wealth changes** (`web/src/lib/wealth-changes.ts`, served by
`/api/wealth/changes?from&to`): what moved net worth between two dates, one row
per product. It walks the same days (`computedDays`) and values each product
with the same function (`productClp`) as the series, and `apportion` rounds the
rows so they add up exactly to the difference between the two points. A date
without a point reads the latest one before it.

- **Sign:** a row is its effect on net worth, so paying a debt is positive.
- **Range:** it starts at the first computed point. Legacy totals have no
  products behind them, so an earlier `from` answers `400` with a `reason`
  (`legacy_totals`, `before_first_record`, `no_history`) and `supportedFrom`.
- **`started`:** a product first observed inside the period. Its whole value
  enters the total, but the first balance (`startedWith`) is neither a gain nor a
  loss; the card shows what it moved after that apart. `debt_reported` and
  `debt_unreported` are the same idea for a card whose debt the institution
  reported on only one of the dates (the series counts an unreported debt as 0).
- **`split`:** contributions and returns of an `investment` or `stock`. It is
  null unless every observation in the period reports `deposited` and a `profit`
  equal to value minus `deposited`. An `investment` is split only for
  `NET_DEPOSIT_INSTITUTIONS` (Fintual), and never once `deposited` goes down:
  other sources may lower it by a withdrawal's share of the cost instead of the
  amount, which a later deposit would hide. A stock is not split when units and
  money do not move together, or when the price paid is over 10% outside the
  share prices observed around it (shares transferred, a merger). Two limits: a
  transfer small enough to stay within that 10% counts as a return, and an
  institution that does not update the value and `deposited` together, but
  reports a matching `profit`, turns a deposit into a return or a loss in a
  period that starts or ends between the two updates.
- **Closed and stale:** snapshots are only stored on change, so
  `products.balance_as_of` tells a balance that stopped being read
  (`lastCheckedOn`) from one that did not move. It only holds the last check, so
  a gap in the past that later scrapes covered does not show.
- **Rates:** both dates use today's rates, like the series, so currency moves do
  not show, and neither do crypto prices (a coin's balance is its units).

Each institution scraper implements:

```python
class BaseScraper(ABC):
    method: str                                  # "email" | "web" | "http_api"
    institution: str                             # "mach" | "banchile" | "buda" | ...
    scrape_transactions() -> list[ScrapedTransaction]
    scrape_products() -> ProductScrapeResult     # products + non-fatal warnings
                                                 # + exchange rates read
```

Both `method` and `institution` are stored per `scraper_runs` row, and
`run_scraper` finishes the row as `success`, `partial`, `error`,
`needs_sign_in` or `skipped`, with every failure and warning joined into `error_message`:

- `partial`: something went wrong but part of the data landed (one leg raised
  while the other wrote, or some products or transactions failed to write
  while the rest were written), or a scraper reported warnings, e.g. a
  BanChile surface that failed all its retries, Fintual goals skipped for
  lacking an id or Fintual stock movements (or a stock's price history) that
  failed to load. Transactions that name a product (`product_external_ref`)
  the database doesn't have yet are a warning too, and don't count as landed:
  the next run writes them. So is a price history that can't be written.
- `error`: something failed and nothing landed.
- `needs_sign_in`: nothing landed and the only failures were legs that raised
  `SignInRequired` (`scrapers/base.py`): the session is gone and only a human
  sign-in brings it back. `MercadoPagoSessionError`, `FintualSessionError`
  and `BciLiderSignInRequired` subclass it. Such a leg is logged as one
  warning line without a traceback, and its message is stored once (both
  legs usually raise the same one), first and without the `transactions: ` /
  `products: ` prefix, so the dashboard's 120-character summary keeps the
  command to run. Alongside another failure it counts as an error (`error`,
  or `partial` when something landed).
- `skipped`: nothing landed and the only failures were legs that raised
  `RunSkipped` (`scrapers/base.py`): the scraper chose not to read this time
  and nothing is broken, e.g. BanChile's `LoginCooldownError`. BanChile's
  startup run is also recorded as `skipped`, without running any leg, when its
  data is fresh (`_skip_startup_run`). Logged and
  deduplicated like `SignInRequired`, after which its message follows; a
  sign-in need wins over it, and alongside another failure it counts as an
  error the same way.

When both legs fail with the identical message (products usually reuse the
transactions session, so a failed login fails both), it is recorded once as
`transactions, products: <message>`; distinct messages stay `transactions:
...; products: ...`. The dashboard shows the message as is and never parses
it.

**Error standard** (`scrapers/errors.py`; Banco Falabella and Santander
use it, the other scrapers move to it later). Leg-fatal failures raise a
`ScraperError` subclass: `LoginError`, `PageChangedError` (an expected
element is missing), `UpstreamError` (site or API unavailable) or
`PayloadError` (unparseable response). Each carries an optional `stage`
("login", "session", "fetch") and `location` (host and path, or an API path,
through `safe_location`: scheme, userinfo, port, query, fragment and `;` path
params are cut off, id-like path segments such as digit runs, uuids,
opaque tokens (also when split by `.`, `-`, `_`, `~`, `+`, `=` or spaces)
or RUT- and e-mail-like text become `:id`, and `data:`,
`javascript:` and `blob:` URLs keep only the scheme name), rendered as
`<message> (stage: X; at <location>)`. `SignInRequired` and `RunSkipped` keep their
statuses and are re-exported there. A failure leaves up to three traces:

- the run message: only a `ScraperError`'s own text; an unexpected exception
  enters it only as `safe_exception_summary(exc)` (type name, plus an HTTP
  status), raised `from None`, since raw Playwright or HTTP text can quote
  typed credentials, URLs with tokens or response bodies;
- the local log, which is trusted with tracebacks: `log_unexpected` writes
  one sanitized line (institution, stage and the safe summary) at WARNING
  with `exc_info` (the service logs at INFO, so a DEBUG traceback is lost).
  The traceback itself is not sanitized and can hold raw Playwright or httpx
  text, which is why it stays in the local log;
- for Playwright scrapers, a snapshot of the tab
  (`backends/failure_snapshot.py`): a full-page screenshot, the page HTML and
  a `meta.json` (institution, stage, location, title, UTC time and any part
  that could not be captured), in
  `local/scraper-failures/<institution>-<yyyymmdd-HHMMSS>-<stage>/`
  (gitignored; dirs 0700 and files 0600; the newest 20 per institution are
  kept). The screenshot masks inputs, textareas, selects and contenteditable
  areas in every frame, iframes included. The HTML is a clone of the top
  document (a frame's DOM is not in it) without field values,
  contenteditable content, `<script>`, `<noscript>`, `<meta>` (its charset
  kept), HTML comments, iframe `src`/`srcdoc` or any `data-*` attribute, and
  every URL in an attribute (`href`, `src`, `srcset`, `action`, `formaction`,
  `poster`) or an inline-style `url(...)` is cut to scheme, host and path. A
  snapshot of a post-login stage still shows the account data the page
  displayed, so it never leaves that directory: never copy one into the
  repo, an issue or a commit. The capture is taken before the logout and the browser close,
  never raises, and runs under one 15 s budget enforced by Playwright's own
  timeouts. `SCRAPER_FAILURE_DIR` overrides the parent directory when
  running on the host (`make dev`); under Docker Compose the scrapers
  container fixes it to a bind mount of the repo's `local/scraper-failures`,
  so snapshots survive a rebuild.

Credentials, raw exception text and a URL's query, fragment, userinfo or
id-like path segments never reach the run message or a snapshot's meta.

Writes are isolated per row: `run_scraper` writes each product separately, and
`write_transactions` runs each transaction (and each product resolution) in
its own `conn.transaction()` block, so a row that fails is rolled back alone
instead of aborting the transaction for every row after it. The dashboard's
`ScraperStatus` widget shows `partial` runs with an amber badge and banner,
`needs_sign_in` runs with a violet badge and banner (with an **Iniciar
sesión** button where the control server supports that institution's sign-in,
see "On-demand refresh"), `skipped` runs with a neutral badge and no banner,
and every finished row with a message expands to its `error_message`.

**Retries.** `scrapers/retry.py` retries idempotent work only, three attempts
with 1 s / 2 s backoff: Buda's and Fintual's GETs, Fintual's read-only `/gql/`
query POSTs and its `/auth/jwt` token POST on transport errors and 429/5xx
(re-signing each Buda attempt, since a nonce can't be reused; the last
response is returned as-is, so Fintual's 401 re-login is unchanged), and
the DB writers (`with_db_retry`) on `psycopg.OperationalError`, which covers a
dropped connection, a pool timeout and serialization/deadlock rollbacks
(inside `write_transactions` a per-row error, those included, counts as
failed instead; only a dropped connection replays its batch). Every writer is
idempotent, so a replay can't double-write; `start_scraper_run` mints its id
before the retry so a replay can't leave a second run stuck in `running`.
Once a product write exhausts its retries on such an error, `run_scraper`
stops writing that run's remaining products, since each would block the event
loop through its own retries. Logins are never retried (a repeated Fintual
`initiate_login` e-mails another 2FA code), and neither are whole legs. The
pool pings each connection before handing it out
(`check=ConnectionPool.check_connection`), so the ones a Postgres restart
killed are replaced rather than failing a write, recycles connections after
30 min, and gives up waiting for one after 10 s so a retry can move on.

`ScrapedTransaction`/`ScrapedProduct` are pydantic envelopes defined in
`packages/product-model`; both carry `institution` (slug), a kind, and
`currency` (plus optional `external_ref`, e.g. one product per Fintual
goal). The writer resolves the chain institution → account → product
(creating missing links via the `uq_products_identity` upsert;
single-user: everything attaches to the oldest user), so e.g. each Buda
currency becomes its own `crypto` product. A transaction lands on the product
of its kind and currency with no `external_ref`, unless it names one in
`product_external_ref` (a Fintual stock position): that product is looked up,
never created, and a miss is counted `unresolved` for a later run.
`internal_transfer` is written to `is_internal_transfer` on insert only, so a
user's change survives re-scrapes. `upsert_product`
shallow-merges `attributes`, always refreshes
`products.current_balance`/`metrics`/`balance_as_of`, and appends a
`product_snapshots` history row only when the metrics payload changed.

`ScrapedExchangeRate` is the third envelope: a rate an institution applies
(`base_currency` priced in `quote_currency`, CLP by default), scoped to one of
its products through a `ProductRef` (kind, currency, external_ref) or
institution-wide (`product` = None), with a Spanish `source` label and the
`reported_as_of` date the institution prints. `run_scraper` writes a leg's
`exchange_rates` after its products with `upsert_exchange_rate`, which looks the
product up by the same identity rule but never creates anything: a rate naming
an unknown institution or product raises `UnresolvedRateScope` and becomes a
run warning (`partial`), as does a failed write. A re-scrape updates the row in
place and records the day's observation in `exchange_rate_observations` (see
[Exchange rates](#exchange-rates)).

`ScrapedPriceHistory` is the fourth: the daily closing prices of one
product's unit (a stock position), as `points` of (`date`, `price`), each day
once, naming the product through a `ProductRef` built from the same helper as
the product's `external_ref`. `run_scraper` writes a leg's `price_histories`
after its products and rates with `upsert_price_history`, which looks the
product up the same lookup-only way (`UnresolvedPriceScope` for an unknown
institution or product, a run warning) and upserts every point in one
transaction into `product_prices` (V038), in the product's currency: a new day
is inserted, a day whose price changed is updated in place, and an unchanged
day is left alone. Nothing is pruned. Each series is written on its own, a
failed one counts into a single warning (by exception type), and none counts
as landed; a transient database error (any `OperationalError`, already
retried) stops the remaining series rather than retrying each. A daily bar's
trading day is its UTC date: Fintual stamps bars at New York midnight
(`T04:00:00Z`), which America/Santiago would move to the day before, so this
is the one place a scraped timestamp is not dated in Chile.

| Institution | Method | Source | Auth | Schedule |
|---|---|---|---|---|
| `fintual` | `http_api` | REST API (`/api/goals`), GraphQL (`/gql/`) and the stocks pricing service | Web session + e-mail 2FA (cached; `make fintual-login`) | 6h (session keepalive every 2h) |
| `buda` | `http_api` | REST API | HMAC-SHA384 signed requests | 1h |
| `skipo` | `http_api` | REST API (`/v2`) | Read-only API key (bearer) | 1h |
| `banchile` | `web` | Browser (Playwright: `banchile_web` + `banchile_movements`) | RUT + password | 24h |
| `mach` | `email` | IMAP (Gmail) | Shared IMAP session | 30m |
| `mercadopago` | `web` | Real Chrome over CDP, in-page fetch of three server-rendered pages (`mercadopago_web`) | A Chrome profile a human signed in to (`make mercadopago-login`; managed by default, reuse via `MERCADOPAGO_CDP_URL`) | 6h |
| `tenpo` | `email` | IMAP (Gmail) | Shared IMAP session | 30m |
| `bci_lider` | `web` | Real Chrome over CDP (`bci_lider_web`) | Autofill in a real Chrome (managed by default; reuse via `LIDER_BCI_CDP_URL` + `make bci-lider-login`; Cloudflare Turnstile) | 24h |
| `santander` | `web` | Headless Playwright login, the SPA's own JSON (`santander_web`) | RUT + password, one login per run | 24h |
| `banco_falabella` | `web` | Headless Playwright login, the rendered DOM (`banco_falabella_web`) | RUT + 6-digit clave, one login per run | 24h |

The email-based scrapers reuse one `ImapSession`: it runs `NOOP` on
each acquire and only re-logs-in when the mailbox has been dropped. imaplib is
synchronous, so every IMAP round trip runs in `asyncio.to_thread` while the
session lock is held: the email scrapers take turns on the connection without
blocking the event loop for the other scrapers.

Each institution declares an `EmailPattern`, and `parse_transaction` applies
it to one email:

- **Sender**: `sender_domains` entries must appear as whole labels of the
  From address's domain (`somosmach` matches `somosmach.com`, never `bci.cl`,
  a display name, or a local part), so MACH no longer claims Banco Bci mail.
  Subject filters ignore case and accents.
- **Amount**: `amount_rules` anchor the figure to its context
  (`anchored("pagaste|compraste")` claims the first `$` figure within 60
  characters after the phrase, never across a sentence end); the anchor that
  appears earliest in the body wins, and a figure no anchor claims (a promo
  banner, a balance line) is never read. An email skipped with such a figure
  is logged at info level with its subject, so new wording shows up.
- **Direction**: an email is income when its subject carries one of the
  pattern's `income_keywords` ("recibiste una transferencia", "devolución") or
  its figure was anchored by an `income=True` rule ("recibiste", "te
  devolvimos"); everything else is an expense.
- **Date**: the `Date` header in Chile's calendar, else the IMAP
  INTERNALDATE, else today with a warning.
- **Coverage**: `EMAIL_IMAP_MAILBOX` (default `INBOX`, opened read-only) and
  `EMAIL_MAX_MESSAGES` (default 100 emails per institution and run, newest
  first; a truncated window logs a warning) apply to every pattern unless it
  sets its own `mailbox` / `max_messages`. Zero amounts are skipped with a
  debug line naming the subject, and an email that fails to parse is logged
  and skipped without costing the rest of the run.

The synthetic corpus in `apps/scrapers/tests/fixtures/emails/` drives
table-driven tests of that behaviour per institution.

### Product model

`packages/product-model` is the single source of truth for product kinds: a
pydantic v2 registry declaring, per kind, the attribute/metric classes plus
`role`, `balance_convention`, `label_es` and a display `family`. `display.py`
holds one column spec per family (source, field, format, flags), with
formats derived from the payload classes, so the dashboard never keeps a
parallel per-kind column map. `make product-model-generate`
emits the derived artifacts — `generated/index.ts` (per-kind TS types,
`KIND_INFO`, `ASSET_KINDS`/`LIABILITY_KINDS`, consumed by `db/schema.ts`,
`networth.ts` and the institutions page, plus `PRODUCT_FAMILIES` and
`FAMILY_INFO`, which `components/institutions/shared.tsx` renders as one
products table per family), `generated/product-model.schema.json`
(the JSON Schema wire contract) and `PRODUCTS.md` (the per-kind field matrix
with placement rationale). A codegen drift test under `make test-py`
regenerates to a temp dir and diffs against the committed output, so the
artifacts can't silently fall behind the registry. The `ScrapedProduct` /
`ScrapedTransaction` / `ScrapedExchangeRate` / `ScrapedPriceHistory` envelopes
are that wire contract in motion: today they
travel in-process from scraper to `db/writer.py`, and the plan is to put the
same validation behind a REST ingest API so non-Python scrapers can submit
data without direct DB access.

### Product management

Scrapers own a product's identity: `(account, kind, currency, external_ref)`
is the `uq_products_identity` key they upsert on, and `attributes`/`metrics`
are typed by kind. The dashboard owns its display metadata, which the writer
never overwrites: `slug` is insert-only there, and `name` moves only while it
still equals `default_name` (V027), the scrapers' name for the product, which
the writer refreshes on every scrape. The management routes follow that
split, with their rules in `lib/management.ts`:

- `PATCH /api/institutions/{slug}/products/{product}` edits `name`, `slug`,
  `parent_product_id`, `is_active` and `display_order`; `name: null` copies
  `default_name` back, so the name follows the scrapers again. Kind,
  currency and external_ref are refused, since changing them would fork the product on its
  next scrape. The one scraper-owned field it writes is a credit card's
  billing days: `statementDay` / `dueDay` (1 to 31, `null` removes the key)
  merge into `attributes` as `statement_day` / `due_day`, for cards whose
  scraper reports none, and any other kind gets a 400 for them. They are the
  exception to the rule above: the writer shallow-merges `attributes`, so a
  scraper that does report the days overwrites the manual value. A new slug
  is canonicalized with the generated-slug rules and must be free across the
  institution (retired products included); the `(account_id, slug)` index
  backstops a scraper minting the same slug mid-edit. Parents stay inside
  the institution and can't form a loop. The institution and product rows
  are locked (`FOR NO KEY UPDATE`) while the rules run, so concurrent edits
  serialize per institution.
- Deactivating a product with no balance is refused: inactive without a
  balance is the retired-ghost shape (`lib/retired-products.ts`) the UI hides,
  so the product could never be reactivated from the dashboard. The writer
  skips an inactive product's balance (`skip_inactive`) but still imports its
  transactions; net worth keeps its last balance, and monitors that reference
  it evaluate as inactive.
- `PATCH /api/institutions/{slug}` edits name, kind, country and URL; the slug
  is the scrapers' key and stays read-only. `PATCH /api/accounts/{id}` renames
  an account, which is safe because resolvers pick an institution's account by
  display order, not by name.

The old `GET /api/balances` is gone: `/api/institutions` already returns every
product with its denormalized balance.

### Deduplication

Transactions are deduplicated via `UNIQUE(product_id, external_id)`:

- Fintual: `fintual_wallet_{type}_{id}` on the USD wallet and
  `fintual_stock_{type}_{id}` on the stock position (`type` is `dep`, `buy`,
  `sell`, `div`, `int`, ...; the id is Fintual's own, the asset order's for buys
  and sells), each leg its own key since keys are unique across a batch
- Buda: `buda_{deposit/withdrawal_id}` (CLP movements only)
- Skipo: `skipo_{ledger_entry_id}` (CLP ledger only)
- BanChile: the bank's own operation id where the portal exposes one, else a
  description-free fingerprint (issue #57). Three forms, each greppable:
  - `bch_op_{transaccionId}`: a checking movement's "ID Transacción", read
    inline from `detalleGlosa` or from the `cartola/detalle-glosa` response
    (all but a small minority of the movements observed); normalised
    (uppercased, punctuation dropped) so a cosmetic drift can't re-key it, but
    not hashed, so it stays debuggable. An all-zero id is a placeholder, not a
    value.
  - `bch_ref_{numReferencia}`: a billed card row's reference ("DDMM
    NNNNNNNN"; a USD row's `numeroDocumento` is "DDMM" + 23 digits); an
    all-zero suffix or a bare "DDMM" means the bank has none, not a value.
    A national row outside `seccionOperaciones` can repeat the reference of
    the purchase it applies to (the stamp tax "IMPUESTO DL 3475" does), so it
    is keyed `bch_ref_{numReferencia}_{SECTIONTAG}` (for example
    `_CARGOSIMPUESTOSABONOS`, plus `_N` for the Nth row of one section with
    that reference); operations rows keep the bare form. A row stored under
    the bare form before the tag existed is adopted onto the tagged key when
    it has the same date and amount and the scrape does not carry the bare key
    itself (then it is the purchase's row).
  - `bch_fp_{md5(fingerprint)[:16]}`: the fallback: checking uses the bank's
    composite `id` plus the running `saldo` (unique and stable together, where
    the composite `id` alone collides for same-second batch credits); the
    card's unbilled leg, which has no id at all, uses posting date +
    authorisation date/time + amount + card last4 + Transbank merchant code;
    a billed row without a usable reference uses date + amount + card + the
    statement date, plus (USD only) the raw `numeroDocumento` and the statement
    section, since a USD payment and credit can share everything else.
    A USD fingerprint is hashed with the currency in front and its amount as a
    two-decimal string, so it can never equal a CLP one.
  None of the forms includes the description or the movement's order or
  multiplicity within a scrape, and only a closed statement's rows (which
  never move) carry a date or a section. Because a movement can
  *change* form
  (a checking one acquiring its operation id on a later run, a card charge
  moving from the unbilled leg to the billed one), `upsert_transactions` adopts:
  a key that matches nothing re-keys the stored row it could be under an older
  key instead of inserting a duplicate, correcting its dates at the same time.
  Candidates are scoped to the same product, amount and source, an `external_id`
  in the `bch_` namespace, and a `transaction_date` equal to either of the
  incoming dates (the stored rows hold the posting date, incoming movements the
  occurrence date: see the two-dates note below); claiming is oldest-first and
  one-to-one, preferring an exact occurrence-date match. See V018 and V019.
- BCI Lider: `bcl_{md5(date|amount|CLP)[:16]}` (no per-movement id in the DOM;
  the description is left out because the portal rewrites it once a charge is
  billed, see V017)
- Santander: `san_mov_{accountingDate}_{movementNumber}` from the bank's own
  movement number (zero padding stripped), stable across separate logins and
  scoped by the posting date, since the number may be a per-posting-day
  sequence; a movement without a number or without a posting date (the
  occurrence date is never substituted) falls back to
  `san_fp_{md5(currency|transactionDate|
  accountingDate|movementAmount|newBalance|chargePaymentFlag)[:16]}`, raw
  fields only and never the description
- Banco Falabella: `bfal_{sha1(date|amount|CLP|persona)[:16]}` over the
  occurrence date, the signed full "Monto total" as an integer, the currency and
  the persona (Titular / Adicional); no per-movement id is exposed in the DOM.
  Description, the installment counter, the section label and the billing month
  are left out because the portal rewrites them once a purchase is billed, so a
  multi-installment purchase (repeated across months) and a movement seen in both
  the unbilled and billed tabs dedup to one row. Two distinct charges on one day
  for the same amount and persona collapse (the scheme's collision limit). Its
  checking movements use `bfal_cc_{sha1(date|amount|CLP|saldo)[:16]}`, adding
  the running balance after the movement (the table has no id and no time of
  day), which tells apart same-day twins unless the balance returns to the same
  figure between them. The balance is also the scheme's re-key risk: if the
  bank re-sorts same-day rows (an earlier-booked movement listed later) or a
  hold or reversal changes a row's printed Saldo, that movement gets a new key
  and is stored a second time
- Mercado Pago: `mp_{movement_id}`, the wallet ledger's own per-row id.
  Savings pots are products, not transactions, told apart by `external_ref`
  `mp_pot_{uuid}`. The rows its retired e-mail leg stored
  (`email_mercadopago_` keys) were deleted by V047
- Email: `email_{institution}_{sha1(Message-ID)[:8]}` (`hashlib`, not Python's
  per-process salted `hash()`); an email without a Message-ID hashes
  `Date|From|Subject|body` instead
- CSV: `csv_{sha256(date|description|amount)}_{n}`, where `n` counts the
  identical rows before it in the same file, so twins are both kept and
  importing the file again adds nothing. It is computed once, from the file's
  own values: later edits never change it. V061 re-keyed the rows stored under
  the older truncated key (`csv_{base64url(date|description|amount)[:24]}`,
  which only covered the date and the first 7 bytes of the description)

### Deleting a transaction (soft vs hard, V033)

Transactions can be edited, recategorized and deleted from the dashboard
(the detail panel edits the row in place; PATCH/DELETE `/api/transactions/[id]`).
Deletion is split by origin, because a hard delete would let the next scrape
bring an imported movement straight back:

- A row with an `external_id` (scraper or CSV) is soft-deleted: `deleted_at` is
  set and the row stays, still holding its `(product_id, external_id)` key, so
  `upsert_transactions` keeps matching it and skips the movement (no writer
  change), and BanChile's adoption path can still re-key a deleted legacy row.
- A row without an `external_id` (manual entry) is hard-deleted, since nothing
  can re-import it.

Every dashboard-facing read filters `deleted_at IS NULL` (the transactions
list and detail, the product movement list, category counts and rule previews,
transfer link candidates and suggestions). The writer's lookups deliberately
do not, so the re-key path above still sees the tombstoned row. A non-null
`categoryId` set by hand also sets `is_manually_categorized`, so the choice
survives the auto-categorization backfill.

### Paging the transaction list

`GET /api/transactions` returns at most 500 rows (`limit`, default 50) in a
total order: `transaction_date`, then `created_at`, then `id`, all descending.
`after` resumes the list below the last row the client holds (keyset paging,
not an offset), so rows a scraper inserts meanwhile neither repeat nor hide
others. The cursor is `<transactionDate>_<createdAt>_<id>`, built from the row's
own fields by `lib/transactions-page.ts`; `created_at` is compared cut to the
millisecond, the precision its JSON carries. On Gastos, "Cargar más" appends one
page of 50, and an edit reloads as many rows as are on screen, in several
requests when they are 500 or more.

### Recurring charges

`GET /api/recurring-charges` detects subscriptions and bills on every read;
nothing is stored. `lib/recurring-charges-db.ts` loads about 15 months of
transactions of cash and card products, and the pure `lib/recurring-charges.ts`
groups them by `normalizeDescription`, product and currency.

- **Series**: the whole group must be one monthly charge; else it splits into
  clearly different amounts that explain at least 80% of it (two plans of one
  merchant); else only an identical amount repeated four times counts (a plan
  behind a gateway). Prices compare in `original_currency` when known. A
  series whose amount varies also needs a steadier day, and must not be a shop,
  restaurant, pharmacy or fuel station; beyond 10% it must look like a bill
  (utility, telecom, insurance, rent, school or toll). Both read the rubro and
  the name.
- **Left out**: texts that name or count instalments, cash withdrawals, card
  payments, and charges a refund of the same amount gave back.
- **Missing**: claimed only when the product's data covers every day the charge
  could have come on, up to `MISSING_MARGIN_DAYS` after the expected one.
  Scraped rows are covered by stretches of the institution's `success` runs
  (`partial` does not count) at most 7 days apart, because the email scrapers
  only search the last `EMAIL_LOOKBACK_DAYS` (7 by default; a lower value would
  leave holes this does not see, and so does a run cut at
  `EMAIL_MAX_MESSAGES`). A stretch ends at the product's
  `balance_as_of` when that is earlier. Rows typed or imported are covered by
  stretches of `csv_import` rows with the same limit; a `manual` row covers
  nothing. A charge months late leaves the list; when the product's data is also
  over 60 days old it is `stale` and still counted. Pending, internal-transfer and hand-deleted rows are no evidence of a series
  but do prove an arrival, and so does a movement of the same product and about
  the same price whose name adds or drops words.
- **Presupuesto**: items match by name, and by amount when the name matches
  only in part. There is no stored link, so renaming an item to something
  unrelated loses the match.

`recurring-charges-accuracy.test.ts` measures precision and recall on a seeded
set of invented histories (`RECURRING_REPORT=1` prints them per kind).

### Card billing status (V044)

A credit card movement is either still "por facturar" or already billed on a
statement ("facturado"). Scrapers report it on `ScrapedTransaction` as
`billing_status` (`unbilled` / `billed`, None when the source does not say)
plus an optional `statement_date`, the closing date of the statement that
billed it, which the envelope (and a CHECK) only accepts on a billed movement.
Neither is ever part of a dedup key, and neither is editable from the
dashboard. The writer inserts both with a new row; on a row it already stored
or re-keys in place it only moves them forward (`_fill_billing`, which locks
the row while it decides): `unbilled` fills a status never reported, `billed`
replaces an unreported or unbilled one, nothing turns `billed` back, and a
stored `statement_date` is never overwritten, so an installment purchase stays
on the statement that first billed it. A scraper that reads whole statements
can also hand them back as `BilledStatement`s (keys per closing date;
`billed_statements()`, only BCI Lider today): after the write `run_scraper`
calls `mark_billed_statements`, which fills the stored rows they list through
the same forward-only rule and never inserts one. A row with nothing to change
is not written, so `updated_at` only moves on a real change. One batch that
sees the same key in both views (unbilled first or billed first) therefore
stores it billed. NULL means "not reported": manual rows, products without a billing
cycle and rows imported before V044, which gain a status on the next scrape
that still sees them. The latest statement's own figures (closing, next
closing and due dates, billed amount, minimum payment) are `CreditCardMetrics`
fields, and the cycle days are `CreditCardAttributes.statement_day` /
`due_day`.

`lib/card-billing.ts` turns those into a card's cycle and what is still owed.
Inicio's "Próximos pagos" (`GET /api/upcoming-payments`) runs the same
`summarizeBilling` over the same newest `PRODUCT_TRANSACTIONS_LIMIT` movements
as the card's page, for every active credit card, so the two agree.
`lib/upcoming-payments.ts` only picks and orders the rows. Unlike the page, it
gives no amount when `products.balance_as_of` is over `STALE_AFTER_HOURS` old,
because a payment made since may be missing. A recent `balance_as_of` does not
prove the movements were read too: neither view notices a run that missed only
those. A run that misses the statement replaces `metrics` without it, so a card
with a billed amount in a recent `product_snapshots` row stays listed, with no
amount. Amounts stay in each card's currency and are never added up. Loans are left out: no scraper
fills their `next_payment_date`.

### On-demand refresh (control endpoint)

Scrapers normally run only on their APScheduler intervals. The scheduled service
(`SCRAPER_MODE=scheduled`) also starts a tiny stdlib `http.server` **control
endpoint** when `SCRAPER_CONTROL_PORT` is set, so the dashboard can force an
immediate scrape:

```
Browser → web POST /api/institutions/refresh {institution?}
        → (SCRAPER_CONTROL_URL) scrapers POST /refresh[/{slug}]
        → scheduler.get_job(slug).modify(next_run_time=now)  ⇒ 202 Accepted
```

- Endpoints: `POST /refresh` (all), `POST /refresh/{slug}` (one, `404` if not a
  configured scraper), `GET /scrapers` (the enabled scraper slugs; the dashboard
  uses it to decide which refresh buttons to enable), `GET /health`.
- Triggering just moves a job's next run time to now, so it reuses each job's
  `coalesce=True` / `max_instances=1` guards: a manual trigger can't overlap a
  scheduled or manual run of the same institution. The startup run
  (`run_all_once`) isn't a job, so those guards don't cover it; `run_scraper`
  itself returns without recording a run when the same scraper's run is still
  in flight, which absorbs a trigger during the startup run. The HTTP call
  returns `202` immediately; the scrape runs asynchronously on the scheduler's
  event loop.
  Jobs also set `misfire_grace_time=None`: APScheduler's default of 1 s would
  drop a run, or a manual trigger, that comes due while sync work (IMAP scans,
  DB writes) holds the event loop.
- Those guards stop overlap, not frequency, so a scraper can also refuse manual
  triggers (`_REFRESH_COOLDOWNS` in `main.py`; only BanChile, issue #28).
  `banchile_web.login_cooldown_retry_after` refuses only a run that would
  certainly need a full login inside the login cooldown: an attempt in the
  window and no cached session file. With a file the trigger goes through (the
  burst the cache serves); if that session turns out dead, the backend skips
  the login and deletes the file, so the next press is refused. Refused,
  `POST /refresh/{slug}` answers `429` with `Retry-After` and
  `skipped: [{slug, retry_after_seconds}]`; `POST /refresh` triggers the rest
  and lists it under `skipped` in its `202`. The dashboard shows either as a
  "consulted recently, try again in N minutes" notice.
- `GET /health` reports the scheduler, not just the server thread: a heartbeat
  job runs on the event loop every 30 s, and the endpoint answers `503
  {"status": "stale"}` once it has gone 10 minutes without one (a wedged loop).
  The Compose `scrapers` service polls it as its `healthcheck`, so a wedged
  scheduler shows as `unhealthy` in `docker compose ps`. Compose only marks
  the container; restarting it on that is up to whatever runs the stack.
- `/login` routes start the `make *-login` flows from the dashboard
  (`interactive_login.py`). `GET /login` lists `{institution, method}` for the
  enabled scrapers that support one: `code` (Fintual: the service signs in with
  its configured credentials, in a thread with its own event loop, and blocks
  until the dashboard posts the e-mailed code to `POST /login/{slug}/code`, at
  most 10 minutes), `browser` (Mercado Pago: `save_login_session` opens a
  visible Chrome for the human), or `refresh` (Lider in managed mode: its run
  already falls back to a visible window when sign-in needs a human, so
  `POST /login/bci_lider` just triggers the job). `POST /login/{slug}` starts
  one (`409` while one is under way, or while a run holds the institution) and
  `GET /login/{slug}` reports `idle|running|awaiting_code|succeeded|failed`
  with a showable `message`. A `code` or `browser` sign-in and a run of the
  same institution never overlap: both claim it in `RunGuard` (`main._RUN_GUARD`),
  and a run that finds it held is skipped without a run row. A successful
  sign-in triggers that institution's job, which is what clears the dashboard's
  violet banner. Because a sign-in opens windows and mails codes, these routes
  refuse any request with a browser `Origin` or `Sec-Fetch-Site` header (a page
  reaching the port directly, DNS rebinding included) and any POST not labelled
  `application/json`; the web reaches them server-side through
  `/api/scrapers/login[/{slug}[/code]]`, behind the proxy's Origin check.
- An answer can go out before the request's body was read (the refusals above
  do). The server then discards that body, never using it, before closing:
  closing on unread data resets the connection and the client can lose the
  answer. Discarding stops after 1 MiB or 2 s in total, so the huge or slow body
  of a refused request cannot hold a thread; past that, or when the request
  itself does not parse, the client can still be reset.
- The server runs on a daemon thread and binds `SCRAPER_CONTROL_HOST`, which
  defaults to `127.0.0.1` (host-dev); Compose sets `0.0.0.0` inside the
  container so `web` can reach it. It's an **unauthenticated** trigger: keep it
  internal (Compose `expose`s port `8080` on the private network; never publish
  it, see #23). The web proxy
  returns `503` when it's unreachable so the UI can explain the outage.

| Var | Service | Meaning |
|---|---|---|
| `SCRAPER_CONTROL_PORT` | scrapers | Port the control server binds (unset ⇒ disabled) |
| `SCRAPER_CONTROL_HOST` | scrapers | Address the control server binds (default `127.0.0.1`; Compose sets `0.0.0.0`) |
| `SCRAPER_CONTROL_URL` | web | Base URL the refresh proxy calls (e.g. `http://scrapers:8080`) |
| `BANCHILE_LOGIN_COOLDOWN_MINUTES` | scrapers | Minimum minutes between full BanChile logins, which also gates manual refreshes (default `10`; `0` disables) |
| `BANCHILE_STARTUP_MIN_AGE_HOURS` | scrapers | The service's startup run skips BanChile when its last successful run is newer than this many hours (default `12`; `0` disables) |
| `BANCHILE_BILLED_STATEMENTS` | scrapers | Card statements per currency each BanChile run reads, newest first (default `2`, at most `12`); raise it for a one-off backfill of older billed history |

### Sealed credentials (V048 to V051)

Scraper credentials can be entered in the dashboard (Credenciales) instead of
the host secret store. The design goal is that the dashboard can **write** a
credential but never **read** one, and that the database alone opens nothing:

```
Browser → web PUT /api/credentials/{slug} { fields }        (validated vs registry)
        → seal each field with HPKE to credential_keys.public_key
        → institution_credentials (slug, field, scheme, key_id, sealed)
        → scrapers POST /credentials/reload
        → open rows with the private key file → overlay os.environ → rebuild jobs
```

- **Keys.** The scraper service owns an HPKE key pair. The private key is a
  PKCS#8 PEM file (`CREDENTIALS_KEY_FILE`, default
  `apps/scrapers/.credentials_key`, Compose `/data/credentials_key`), created on
  first start with `O_EXCL` + mode `0600` and linked into place atomically (a
  concurrent creator's key wins). It is opened with `O_NOFOLLOW` and refused
  when group/others can read it or another user owns it; the service then
  runs on the env fallback only. The public key, its algorithm and its id
  (hex SHA-256 of the raw public key) go into the `credential_keys` ring
  (V049), where at most one key is `active`. A v2 key file is a PKCS#8
  `PRIVATE KEY` with the X-Wing OID (`1.3.6.1.4.1.62253.25722`, no
  parameters) holding the 32-byte X-Wing seed, encoded and parsed strictly
  by hand (a minimal DER reader: the AlgorithmIdentifier's OID decides
  whether a file is X-Wing, and an X-Wing file must be exactly that
  structure, with minimal lengths and nothing left over); `load_key` also
  accepts a v1 X25519 PKCS#8 and refuses anything else. Every read or write of the private key goes through
  `KeyFile` (scrapers/credentials.py), the seam a secret manager can replace.
- **Schemes.** HPKE (RFC 9180) base mode with HKDF-SHA256 and AES-256-GCM;
  the KEM follows the key, and every row stores the scheme it was sealed
  with:

  | Scheme | KEM | Public key | `enc` |
  |---|---|---|---|
  | `hpke-x25519-sha256-aes256gcm-v1` | DHKEM(X25519, HKDF-SHA256) | 32 B | 32 B |
  | `hpke-mlkem768x25519-sha256-aes256gcm-v2` | MLKEM768-X25519, i.e. X-Wing (draft-ietf-hpke-pq, KEM id `0x647a`; draft-connolly-cfrg-xwing-kem) | 1216 B (ML-KEM-768 1184 then X25519 32) | 1120 B (ML-KEM ciphertext 1088 then X25519 32) |

  v2 is a hybrid post-quantum KEM, against "harvest now, decrypt later": a
  database copy that leaks without the private key stays closed even to a
  future quantum computer, and it is never weaker than X25519 alone. The X-Wing private key is a 32-byte seed;
  SHAKE256(seed, 96) gives the ML-KEM-768 seed (64 bytes) and the X25519 key
  (32), and the shared secret is SHA3-256(ss_ML-KEM, ss_X25519, ct_X25519,
  pk_X25519, label). `generate_key` makes v2 keys, so new installs start on
  v2. The web seals only v2: `seal.ts` refuses a key published under any
  other algorithm (or a public key of the wrong length), so an older
  install's v1 key cannot take new saves; the scraper still loads a v1 key
  file and opens its v1 rows, and rotation re-seals every row to the new v2
  key with the v2 scheme. The route stores the scheme `seal.ts` returns; the
  scraper opens only rows whose scheme matches the key's, and the
  Credenciales page asks to re-enter any other.
  `@hpke/core` runs the HPKE layers on the web, with X-Wing as a
  `KemInterface` over `node:crypto` (`xwing.ts`: native ML-KEM-768 through
  `crypto.encapsulate`, X25519 through `diffieHellman`), which is why the web
  needs Node 24.7 or later. It only seals: private keys and decap throw
  `NotSupportedError`, and the tests open with the recipient side in
  `apps/web/src/lib/__tests__/xwing-recipient.ts`; the scraper uses `cryptography`'s
  `hazmat.primitives.hpke` (`MLKEM768X25519PrivateKey` for v2). The HPKE
  `info` is `el-chanchito/credential \0
  scheme \0 slug \0 field \0 key_id` (the scheme of the key sealed to), so
  a ciphertext opens only for its own scheme, institution, field and key;
  `sealed` is `enc || ciphertext`.
- **Compatibility tests.** Both sides check X-Wing against the published
  vectors, trimmed into fixtures that name their source commits
  (`apps/web/src/lib/__tests__/fixtures/xwing-vectors.json`,
  `apps/scrapers/tests/fixtures/credentials/xwing_vectors.json`): the two
  KEM `0x647a` vectors of draft-ietf-hpke-pq (public key from the seed, then
  decap in the web tests and a full HPKE open in Python) and the three X-Wing
  vectors (public key from the seed; the web tests also decap). Two checked-in fixtures sealed by the TypeScript code with
  throwaway keys, `ts_sealed.json` (v1, frozen since the web stopped sealing
  v1) and `ts_sealed_v2.json` (v2, a binding entry with non-ASCII values
  included), are opened by the Python tests to keep both sides in step.
- **Registry.** `packages/product-model/product_model/credentials.py` lists
  each institution's fields (label, env var, identifier or secret, input
  hints, pattern) and is generated into the TS index, so the form, the API
  validation and the scraper overlay share one list. Identifiers (RUT,
  e-mail) are sealed too. `required` is exactly what `build_scrapers()` gates
  on (a test checks every spec). `max_length` is capped (`MAX_FIELD_LENGTH`, 740
  characters) so 4 bytes per character plus the largest scheme's overhead
  (v2: 1120-byte `enc` and 16-byte tag) fit V051's 4096-byte CHECK, whichever
  key seals the field.
- **Bound secrets.** A secret with `binds` (the IMAP password binds the IMAP
  host and user) is always saved together with the fields it binds (the API
  refuses a partial group, and deleting one member deletes the group), and is
  sealed with `bind:<sha256 of the bound values>` appended to its `info`. On
  open, the scraper computes that digest from the effective host and user; if
  the password does not open, or there is no stored password while the host or
  user came from the store, `EMAIL_IMAP_PASSWORD` is left unset, the secret
  store's value included. HPKE base mode does not authenticate the sender, so
  a database writer can plant rows; this binding keeps a planted host from
  receiving the real password. A stored host must also be in the registry's
  `allowed_values` unless `EMAIL_IMAP_ALLOW_CUSTOM_HOST` is set (checked by
  both the API and the scraper). Values with C0/C1 controls or unpaired
  surrogates are refused on both sides.
- **Overlay.** At startup (both modes) and on `POST /credentials/reload`, the
  service opens every row and writes the values over `os.environ` under the
  registry's env var names, the ones the scrapers already read. Stored values
  win; a field with no row gets the environment's original value back (a
  snapshot taken before the first overlay), so deleting a stored credential
  restores the secret store's. Rows sealed to another key, or that fail to
  open, are skipped with a warning naming slug and field only and reported as
  needing re-entry.
- **Reload.** `ScraperSet.rebuild()` re-runs `build_scrapers()`: a scraper that
  lost its credentials loses its job, a new one gets one, and one whose
  credential env changed (compared by an in-memory keyed digest, never the
  values) gets a fresh instance through `job.modify(args=...)`. A run in
  flight keeps its instance; `max_instances=1` still prevents overlap. A
  change clears Fintual's `.login-failed` marker and a Tenpo change resets the
  IMAP session. That marker also holds a salted scrypt fingerprint of the
  Fintual and IMAP credentials the failed sign-in used, so the scraper itself
  lifts the block when any of them differs (an IMAP fix included); a legacy
  timestamp-only marker keeps blocking and is rewritten with the current
  fingerprint. Cached sessions (Fintual cookies, BanChile storage state) carry
  a `<session>.account` marker (0600, a salted SHA-256 of the RUT or e-mail,
  never the identifier; normalized first, so `11.111.111-1` and `11111111-1`
  are one account (without a hyphen the last digit is the check digit only
  when mod-11 validates it), and a marker from before normalization still matches and
  is rewritten), written on every save and checked on every load: a
  session of another account is discarded, whether the change came from the
  dashboard or the env, and even when a run on the old credentials writes its
  session back afterwards. A session with no marker (saved before markers
  existed) is discarded too: nothing says whose it is, and the env value at
  load time does not prove it either. The cost is one sign-in after upgrading
  (BanChile signs in with its clave; Fintual mails a code, read from the inbox
  when IMAP is the same account, else the run ends `needs_sign_in`). `POST
  /refresh/{slug}` only accepts scraper slugs, never the internal jobs. The control server reads an immutable
  snapshot of the scraper set, swapped on each rebuild. The dashboard runs a
  scraper the save just enabled through `POST /refresh/{slug}`. With the
  control port set, the scheduled service stays up with no scrapers, waiting
  for credentials.
- **Startup.** `CredentialManager.start()` only loads (or creates) the key
  file; the database work runs on a background thread and in a `credentials`
  scheduler job (every 60 s, on a worker thread), so the control server and
  heartbeat answer while the database is down. The first scrape waits on
  `CredentialManager.settled` (rows applied, or known unusable: no key, key
  mismatch, missing tables), so no scraper logs in with credentials the
  dashboard replaced; the scraper set is built then, without resetting
  sign-in markers. `GET /credentials/status` also kicks a background attempt
  while the key or rows are pending.
- **One key per database.** Each sync runs `sync_key` in one transaction under
  an advisory lock: an empty ring gets the service's key; a different active
  key is never replaced while any row is sealed to it (`key_mismatch`: the
  service opens nothing, reports it in its status and logs the fix); with no
  row sealed to it, a service that has not yet published in this process
  takes it over. A service displaced later stays in `key_mismatch` (no
  ping-pong). `make credentials-reset-key` retires the active key for the
  local one whatever it owns, after a typed confirmation.
- **Rotation.** `rotate_key_file` (credential_manager.py), used by the
  service when the active key is older than `CREDENTIALS_KEY_MAX_AGE_DAYS`
  (default 90, 0 off; checked on the `credentials` job, retried an hour after
  a failure, which is recorded on the key row) or is not v2 (an older
  install's v1 key, rotated on the first check whatever its age or the
  setting, since the web refuses to seal to it: `key_needs_rotation`) and by `make
  credentials-rotate`: under the key file's `flock`, write the new key to
  `<key file>.next` (O_EXCL, 0600, fsync), then in one transaction lock the
  active key row FOR UPDATE, open every row sealed to it and seal it to the
  new key (the `info` binds the key id, so this is a full re-encrypt; binding
  secrets keep their binding), retire the old key and insert the new active
  one (the new key is always v2, so a v1 key's rows move to the v2 scheme;
  since V051 only a v2 key can become active, while a v1 key that already
  was active stays so until this rotation retires it);
  then `rename(.next, key file)`, which unlinks the old private key, so
  older database backups open with nothing the app keeps (snapshots, volume
  backups or copies of the key file still hold it: the rename does not erase
  the disk). Rows that cannot be opened stay as they were and need re-entry.
  Recovery (`recover_pending`, on every sync and before every rotation or
  reset, under the key file lock): key temp files are swept (every key write,
  first start included, happens under that lock, so any temp is stale); then,
  after taking the ring's advisory lock (so an in-flight rotation's COMMIT is
  visible first), a `.next` whose key the ring knows is promoted, one is
  discarded only when the ring shows the key file's current key active
  without it, and anything else (another database, a recreated one, no key
  file) keeps both files: status `pending_unresolved`, logged once, Guardar
  disabled. `make credentials-reset-key` then renames it to
  `.next.aside-<time>` (never deleted; the sweep ignores it). A rotation the
  database refused (`KeyRingConflict`, rolled back) discards its `.next` at
  once. With the database unreachable both files stay. A key or lock file
  error (EACCES, EROFS, ENOLCK) settles on the env fallback as
  `key_unavailable` instead of being retried as an outage. Rotation and reset
  are refused where flock is missing (native Windows). The running
  service picks up a key the CLI rotated or reset on disk at its next sync
  (the CLI also calls `POST /credentials/reload` best effort).
- **Concurrent saves.** The dashboard seals to the active key, checks the
  running service holds it, then stores in a transaction that first locks
  that key row FOR SHARE (`upsertSealedFields`): a rotation waiting on it
  re-seals the new rows; a save waiting on a rotation finds its key retired,
  stores nothing, and the route seals once more to the new key (409 if it
  changes again). V049's trigger enforces "only under the active key" for any
  writer. Only the long-running service creates, publishes or rotates a key:
  `main_once` and the login CLIs load an existing key (or a pending `.next`)
  read-only and use the rows only when it is the active one. The dashboard
  seals only after the running service confirms it holds the active key
  (`saveBlocker`, shared by `GET /api/credentials` to disable Guardar and by
  PUT to answer 503 with the same `reason`).
- **Never a value out.** `GET /api/credentials` selects metadata columns only
  and merges the control server's `GET /credentials/status` (booleans per env
  var and the key id). No route, log line, error message or exception text
  carries a value; responses are `no-store`. The routes sit behind the same
  proxy guards (session, cross-site write refusal) as every other API route.
- **Threat model.** Database dump or leaked `DATABASE_URL`: nothing opens. Key
  file plus database, or the scraper process's memory: everything opens. An
  old database backup plus a key file stolen after the next rotation: nothing
  opens, unless the old key survives in a filesystem snapshot, a volume
  backup or a copy of the key file. Out of scope for now: moving the existing secret store into the
  database automatically, and a secret manager (Docker secrets, a KMS) behind
  `KeyFile`.

| Var | Service | Meaning |
|---|---|---|
| `CREDENTIALS_KEY_FILE` | scrapers | Private key file for the sealed credentials on host runs (default `apps/scrapers/.credentials_key`); Compose hardcodes `/data/credentials_key` |
| `CREDENTIALS_KEY_MAX_AGE_DAYS` | scrapers | Rotate the credentials key once it is this many days old (default 90; `0` never, except that a v1 key is always rotated to v2) |
| `EMAIL_IMAP_ALLOW_CUSTOM_HOST` | web, scrapers | `1` allows a stored IMAP host outside the known-provider list |

## Dashboard authentication

The dashboard is single-user by design, so auth is a **shared secret**, not a
user system: `DASHBOARD_PASSWORD` plus a signed session cookie. There is no auth
table, no session table and no third-party dependency.

- **Enforcement point**: `apps/web/src/proxy.ts` (Next 16 renamed the
  `middleware` convention to `proxy`; it runs on the Node.js runtime). It gates
  every path except Next's static output, so a new page or API route is
  protected the moment it exists. Route handlers hold no auth logic of their own.
- **Session**: `apps/web/src/lib/auth/session.ts` mints
  `{expiresAtMs}.{HMAC-SHA256}` with Web Crypto. The key is
  `PBKDF2-SHA256(context ‖ DASHBOARD_PASSWORD, fixed salt, 210k iterations)`, so
  there is exactly one secret and rotating the password invalidates every
  outstanding session. PBKDF2 (rather than a bare digest) is what keeps a leaked
  cookie from yielding the password offline: the token is known plaintext. The
  derived key is memoized per password, keyed on the password itself so a
  rotation can never be served a stale key. Expiry is absolute, never sliding.
  Cookie: httpOnly, `SameSite=Lax`, `Secure` when the request is HTTPS
  (`X-Forwarded-Proto` counts only with `DASHBOARD_TRUST_PROXY`, below), and
  named `__Host-chanchito_session` whenever it is `Secure` so a sibling subdomain
  cannot toss a cookie over it. On a secure request only the pinned name is read,
  so a tossed plain cookie is not even looked at; plain HTTP, the one channel
  where browsers reject the prefix, still accepts the unprefixed name. Logout
  clears both.
- **Re-login policy**: `DASHBOARD_SESSION_MAX_AGE` (duration, seconds,
  `browser`, or `unlimited`; default `12h`), parsed in
  `apps/web/src/lib/auth/config.ts`. Invalid values fail closed to the default,
  and durations are clamped to the 400-day browser cookie ceiling.
- **Brute-force protection** (`apps/web/src/lib/auth/throttle.ts`): three layers,
  ordered by how much a remote party can influence them. There is exactly one
  account and one way in, so availability is part of the threat model: no remote
  party may be able to keep the owner from logging in.
  1. A **global** promise mutex serializing every attempt, so the 500 ms delay on
     failure is a real ceiling (~2 attempts/s) rather than a per-request pause
     that concurrency erases. Nothing can be spoofed to escape it and it covers
     distributed attacks, which is why it, and not a global lockout, is the
     backstop.
  2. A **global** queue bound (8 attempts): past that, callers get `429`
     immediately instead of parking the owner's request behind a long chain of
     500 ms failures, and memory stays bounded.
  3. A **per-client** progressive lockout: after 5 consecutive failures from one
     client, `429` with `Retry-After`, backing off exponentially from 5 s to a
     5 min cap. Scoped per client so a lockout an attacker triggers lands on the
     identity it used. A successful login clears that client's state, 15 idle
     minutes decay the counter (so the backoff cannot ratchet up forever), and
     after 30 continuous minutes of lockout the password is checked again for
     that client (a correct one gets in, a wrong one still gets `429`), which
     bounds a targeted denial of service.

  Client identity comes from `X-Forwarded-For`: its first entry when
  `DASHBOARD_TRUST_PROXY` is set, otherwise the header as a whole, which
  `next start` fills from the connection's remote address when the caller sent
  none (`NextRequest.ip` is gone since Next 15). A forged value only buys the
  forger its own bucket, which is exactly why the un-spoofable ceiling is layer 1
  and the lockout is layer 3. There is deliberately no global lockout: any global
  counter can be driven by an unauthenticated attacker, and a single failure needs
  no knowledge of the password (an empty body counts).
- **Trusting a proxy** (`DASHBOARD_TRUST_PROXY`, parsed in
  `lib/auth/config.ts`): `X-Forwarded-Host`, `X-Forwarded-Proto` and
  `X-Forwarded-For` are client-writable, and `next start` stamps the first two
  from the connection when absent, so they are ignored unless this one flag says
  a reverse proxy is in front. Off: the Origin check compares `Host`, and
  `Secure` needs an HTTPS connection with no forwarded scheme in play at all
  (`request.url`'s scheme is itself built from `X-Forwarded-Proto`, so a present
  but untrusted header means "not secure" rather than "ask the URL"). On: the
  first entry of each is honored. The flag exists because trusting the
  forwarded host let any caller send a matching forged host/`Origin` pair, and
  trusting the forwarded proto let a phantom `https` produce a `Secure`
  `__Host-` cookie that the browser silently drops (the login loop documented in
  USAGE.md). The login route logs one warning when `Secure` rests on the
  forwarded header alone while the connection is plain HTTP, and the login page
  re-checks `/api/auth/session` before navigating so a dropped cookie surfaces as
  an error instead of a loop.
- **Fail-closed posture** (`decideAuthMode`, a pure function so it is unit
  tested):

  | `DASHBOARD_PASSWORD` | `NODE_ENV` | Behavior |
  |---|---|---|
  | set | any | Enforced: pages redirect to `/login`, `/api/*` answers `401` |
  | unset | production | Misconfigured: pages show a "not configured" notice, `/api/*` answers `503` |
  | unset | development | Disabled: no login, so `make dev` needs no setup; only a loopback `Host` is served and cross-site writes are still refused |

- **Public surfaces**: `/login`, `POST /api/auth/login`, `GET /api/auth/session`,
  `POST /api/auth/logout`, `/favicon.ico`, `_next/static` and `_next/image`.
  Nothing else. Logout is public on purpose: it only deletes a cookie, and
  gating it would leave an expired token permanently stuck in the browser.
- **CSRF** (`apps/web/src/lib/auth/csrf.ts`): `SameSite=Lax` only stops
  *cross-site* requests, so a sibling subdomain or any host under a shared public
  suffix (`*.duckdns.org`, `*.nip.io`, `*.ngrok-free.app`) would otherwise be
  free to POST to every API. Mutating `/api/*` requests are therefore checked
  against two allow-lists before any handler runs, `403` on failure, in every
  auth mode: with no password (`make dev`) this is the only thing keeping any
  page the browser visits from writing transactions or starting bank logins.
  `Sec-Fetch-Site` must be `same-origin`, `none` or absent (case-insensitive; an
  unknown value is refused), and `Origin`, when present, must match the request's
  own host. The Origin comparison uses `Host` (or
  `X-Forwarded-Host` with `DASHBOARD_TRUST_PROXY` on) rather than
  `request.nextUrl.origin`, and ignores the scheme: behind a TLS-terminating
  proxy `nextUrl.origin` is the internal `http://host:port` while the browser
  sends the external HTTPS origin, so comparing those two would reject every
  legitimate write. Comparing hosts stops a page that addresses us by our own
  name (it sends our host in `Host` and its own in `Origin`), but not DNS
  rebinding: a page on `attacker.example` re-pointed at our address sends
  `attacker.example` in both and is genuinely same-origin, free to read as well
  as write. With auth enforced the session cookie, bound to our name, keeps it
  out. With auth disabled the proxy first refuses every request, pages and
  reads included, whose raw `Host` is not `localhost`, `127.0.0.1` or `[::1]`
  (any port; `X-Forwarded-Host` is ignored), with a `403`. `OPTIONS` counting as
  mutating is load-bearing rather than an oversight: it is what refuses the
  preflight that forging a header forces, so no browser-reachable path survives.
  An absent `Origin` is allowed because browsers always send one on a
  cross-origin write; only non-browser clients (curl, scripts) omit it.
  JSON routes also require `Content-Type: application/json` (`415` otherwise,
  `readJsonBody` in `lib/api/validation.ts`), which is the label that forces a
  browser preflight: a form post or `text/plain` fetch never gets that far.
- **Caching**: authenticated pages are served `Cache-Control: private, no-store`
  and the login redirect `no-store`. Protected pages build as static and would
  otherwise carry a year-long `s-maxage`, which a CDN could hand to an anonymous
  visitor. Redirect-back targets (`?next=`) are validated as same-origin
  relative paths.
- The scraper control endpoint stays unauthenticated and internal (above); the
  dashboard password protects the `/api/institutions/refresh` proxy in front of
  it, which is what #23 asked for.

**Multi-user: DEFERRED.** Real per-user sessions (Auth.js or Lucia against the
existing `users` table, hashed credentials, per-user data scoping) are only worth
their complexity once a second person actually uses an instance. Until then the
shared secret is the whole model, and the `users` table stays unused by the web
app.

## Dashboard theme

`lib/theme.ts` owns the theme. `themeScript` runs inline in `<head>`, before the
first paint, so no page shows the wrong theme while loading. It reads the choice
(`light`, `dark` or `system`) from `localStorage` and sets `data-theme` and the
`dark` class on `<html>` plus the browser's `theme-color`. It then follows the
system, other tabs and the switch in the sidebar. With nothing stored the theme
is `DEFAULT_THEME`.

The colors live in `app/globals.css`, and `theme-contrast.test.ts` fails when a
pair it lists drops below WCAG AA: 4.5:1 for text, 3:1 for focus rings, icons and
the light theme's field borders (dark's are fainter). It does not know a chart's
series colors, nor pairs that only a component makes. Besides the tokens, it:

- keeps the Tailwind text shades red-600, green-600, green-700, amber-600,
  violet-600 and blue-600 readable in each theme, so they need no `dark:`
  variant. Any other shade from 600 up needs one. A solid fill that must
  keep its exact color, such as a chart's legend, uses the hex value.
- restyles the text of recharts' legend and default tooltip, plus its axes, grid
  and tooltip box in dark, so a chart needs no theme code of its own. A series
  color needs 3:1 against both backgrounds.

Fading gray text with `opacity` breaks that contrast in light, where the grays
have no margin left. An inactive or resolved row or card uses
`text-muted-foreground`. An inactive one also puts `grayscale` on its text and
badges; a monitor's small chart keeps its colors. Gray text fades only in passing
states, such as a list that is reloading.

## Testing and CI

The web app is tested with vitest (`make test-ts`); each Python package runs
its own pytest suite (`make test-py`: `apps/scrapers/tests`, then
`packages/product-model/tests`, then `scripts/tests`), with the test tooling
in the `dev` dependency group of the root `pyproject.toml`. The Python side is a
uv workspace (members `apps/scrapers` and `packages/product-model`, one
`uv.lock`, one `.venv` at the repo root); ty (`make typecheck-py`, configured
in `[tool.ty]` of the root `pyproject.toml`) type-checks every Python tree. Most scraper tests drive parsers and
the writer's decisions through fakes. `test_writer_db.py` runs the real
writer SQL instead: `apps/scrapers/tests/conftest.py` builds a
`chanchito_test_tpl_*` template database once per session from every
migration file (each in its own transaction, recorded in `_migrations` like
`migrate.mjs` does), and each test clones it into its own `chanchito_test_*`
database, points `DATABASE_URL` at it, resets the writer's pool, and drops it
at teardown. The server comes from `TEST_DATABASE_URL`, which must name a
disposable one: unset, the DB tests skip (in CI they fail); set but
unreachable, they fail. The web suites that need real SQL
(`apps/web/src/lib/__tests__/*.db.test.ts`) follow the same rule through
`describeDb` in `db-suite.ts`: each creates its own `chanchito_test_*`
database, applies every migration with `migrate.mjs`, and drops it at the end.
`make test-db` runs every suite on such a server, the `postgres-test` compose
service (profile `test`, so `make up` never starts it; data in tmpfs; port 5436
or `POSTGRES_TEST_PORT`).

CI (`.github/workflows/ci.yml`, GitHub Actions) runs on every pull request and
push to `main`. The lint and test jobs: `web` (`make typecheck-web`, `make
lint-web`, `make test-ts` with its own `postgres:16-alpine` service, so its DB
tests run too), `python-lint` (`ruff check`, `ruff format --check` and `ty
check` over every Python tree; Ruff is configured by the root `ruff.toml`, ty
by the root `pyproject.toml`, and both are pinned in its `dev` group), `python`
(`uv sync --locked`, then `make test-py` against a `postgres:16-alpine`
service, so the DB tests run rather than skip) and `python-cross-platform` (the
same suites, DB tests deselected, natively on macOS and Windows). The Python
jobs install through `astral-sh/setup-uv` from `uv.lock`. None downloads a
Playwright browser; no test launches one.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 16 (App Router) + React 19 + TypeScript |
| UI | Tailwind CSS 4 + shadcn/ui (New York) + Recharts |
| ORM | Drizzle ORM |
| API validation | zod (request bodies and query strings, `lib/api`) |
| Database | PostgreSQL 16 (Alpine) |
| Scrapers | Python 3.12 + httpx + Playwright + APScheduler |
| Product model | pydantic v2 registry, code-generated into TypeScript + JSON Schema |
| DB Driver (Python) | psycopg3 + psycopg-pool |
| Containerization | Docker + Docker Compose |
| Package Manager | pnpm (workspaces) |
| Testing | vitest (web) + pytest (scrapers, product-model; DB tests on a throwaway PostgreSQL) |
| CI | GitHub Actions |

## Calendar days

A day means Chile's calendar day, not the UTC one: at 22:30 in Santiago UTC is
already on the next day, and at a month end in the next budget month.

- **Scrapers** convert real timestamps explicitly to `America/Santiago`, so the
  process timezone does not matter; a date the source prints is taken as is.
  Fintual's daily price bars are the one exception (their trading day is the
  bar's UTC date).
- **Dashboard, in the browser**: form defaults use `formatLocalDate`
  (`lib/monitors/dates.ts`), the device's own calendar day (Chile's, unless the
  device is set to another timezone).
- **Dashboard, on the server**: monitor evaluation, history replay, the
  wealth series, transfer suggestions and the default month of the adjustment
  candidates read local date parts, so they follow the process timezone
  (exchange-rate staleness and card billing do not: they use `santiagoDay`).
  Compose sets `TZ` to `America/Santiago` on `web` and `scrapers`, since both
  images default to UTC; a host run (`make dev`) uses the machine's timezone
  unless `TZ` is set.

| Var | Service | Meaning |
|---|---|---|
| `TZ` | web, scrapers | Process timezone in Compose (default `America/Santiago`). Must be an IANA name: with another value the scraper scheduler does not start and Node falls back to UTC |

## Monorepo Structure

```
el-chanchito/
├── .github/workflows/ci.yml          # CI: typecheck, lint, vitest, pytest
├── apps/
│   ├── web/                          # Next.js dashboard
│   │   ├── src/
│   │   │   ├── app/
│   │   │   │   ├── (auth)/           # Login + "not configured" notice
│   │   │   │   ├── (dashboard)/      # All pages with sidebar layout
│   │   │   │   │   ├── page.tsx      # Inicio
│   │   │   │   │   ├── monitors/     # Monitores (list, new, [id], [id]/edit + variaciones)
│   │   │   │   │   ├── history/      # Historial
│   │   │   │   │   ├── institutions/ # Instituciones, [institution], [product]
│   │   │   │   │   ├── expenses/     # Gastos + CSV import, by category, by rubro, recurring
│   │   │   │   │   ├── categories/   # Categorías (categories, spend, suggestions)
│   │   │   │   │   ├── automations/  # Automatizaciones (aliases/ redirects here)
│   │   │   │   │   ├── budget/       # Presupuesto (fixed/ redirects here)
│   │   │   │   │   └── transfers/    # Movimientos internos
│   │   │   │   └── api/              # 13 API route groups
│   │   │   ├── components/
│   │   │   │   ├── automations/      # Automation list, editor, condition builder, preview
│   │   │   │   ├── charts/           # Interactive chart + axis ranges
│   │   │   │   ├── dashboard/        # ScraperStatus, UpcomingPaymentsCard, CsvImport
│   │   │   │   ├── institutions/     # Per-family product tables, refresh, logo tile
│   │   │   │   ├── monitors/         # MonitorCard, MonitorForm
│   │   │   │   ├── layout/           # Sidebar, theme switch
│   │   │   │   └── ui/               # shadcn components
│   │   │   ├── lib/
│   │   │   │   ├── api/              # zod request schemas + 400 helpers
│   │   │   │   ├── automations/      # Automation schemas, presets, summary, editor form state, DB helpers
│   │   │   │   ├── monitors/         # Expression language, evaluation, history + variaciones
│   │   │   │   ├── auth/             # Session, throttle, CSRF, config
│   │   │   │   ├── db/               # Drizzle schema + connection + resolver
│   │   │   │   ├── api-json.ts       # getJson: a page's GET, checked and with a timeout
│   │   │   │   ├── use-api-data.ts   # useApiData: getJson as a hook (data, error, reload)
│   │   │   │   ├── institution-logos.ts
│   │   │   │   │                     # Slug -> logo file in public/logos/
│   │   │   │   ├── networth.ts       # Asset/debt derivation per kind
│   │   │   │   ├── rates.ts          # CLP conversion (Buda public tickers)
│   │   │   │   ├── budget.ts         # Presupuesto split (per kind, Sobra, draft)
│   │   │   │   ├── clp-input.ts      # The parser behind every typed CLP amount ("45.000" is 45000)
│   │   │   │   ├── transactions-page.ts
│   │   │   │   │                     # Cursor paging over GET /api/transactions
│   │   │   │   ├── budget-engine.ts  # Wealth + fixed-expense helpers
│   │   │   │   └── utils.ts          # cn(), formatCLP()
│   │   │   └── proxy.ts              # Auth enforcement (Next 16 proxy)
│   │   ├── public/
│   │   │   └── logos/institutions/   # One logo per institution slug
│   │   └── Dockerfile
│   │
│   └── scrapers/                     # Python scraper service
│       ├── scrapers/
│       │   ├── credentials.py        # HPKE open, key file, env overlay (sealed credentials)
│       │   ├── backends/             # email, banchile_web, banchile_movements, bci_lider_web,
│       │   │                         #   real_chrome, mercadopago_web, santander_web,
│       │   │                         #   banco_falabella_web, fintual_stocks
│       │   └── institutions/         # 10 scrapers: banchile, banco_falabella, bci_lider, buda,
│       │                             #   fintual, mach, mercadopago, santander, skipo, tenpo
│       ├── db/                       # Connection pool + writer + slug + credentials
│       ├── tests/                    # pytest (conftest.py: per-test DB fixtures)
│       ├── main.py                   # Entry point + scheduler + control endpoint
│       ├── credential_manager.py     # Key + overlay lifecycle for the stored credentials
│       ├── credentials_admin.py      # make credentials-status / -rotate / -reset-key
│       ├── pyproject.toml           # uv workspace member: runtime deps + pytest config
│       └── Dockerfile
│
├── packages/
│   ├── db-schema/                    # Shared SQL migrations
│   │   ├── migrations/               # V001 through V038 (V026 reserved by an open branch)
│   │   └── migrate.mjs               # Migration runner
│   └── product-model/                # Product-kind registry (pydantic v2)
│       ├── product_model/            # kinds, attributes, metrics, display, envelopes
│       ├── scripts/generate.py       # emits the derived artifacts
│       ├── generated/                # index.ts + product-model.schema.json
│       └── PRODUCTS.md               # generated per-kind field matrix
│
├── scripts/                          # dev.sh (make dev), secret_store.py + load-secrets.sh (secret store)
├── docs/screenshots/                 # README screenshot (synthetic data)
├── docker-compose.yml               # + postgres-test (profile `test`) for DB tests
├── pyproject.toml                    # uv workspace root: dev tools (pytest, ruff, ty) + ty config
├── uv.lock                           # locked Python dependencies (uv sync --locked)
├── ruff.toml                         # Ruff config for every Python tree
├── Makefile
├── README.md
├── USAGE.md
└── ARCHITECTURE.md
```
