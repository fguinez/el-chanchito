-- V057: A daily history of the exchange rates institutions apply.
--
-- exchange_rates (V024) holds only the latest rate per scope, overwritten on
-- every scrape. This table keeps one row per scope, currency pair and day, so
-- the product page can chart how an institution's rate moved and compare it
-- with the market reference on the same days.
--
-- Scope: the same as exchange_rates. `product_id` NULL means the rate applies
-- to every product of the institution in `base_currency`; a product-scoped
-- row also carries its product's `institution_id`.
--
-- Day rule: `observed_on` is the day the rate is valid for. That is
-- `reported_as_of` when the institution prints a validity date, else the day
-- of the scrape in America/Santiago. A re-scrape that lands on the same day
-- updates that day's row (rate, source, reported_as_of, observed_at); a new
-- day adds a row. `rate` is quote units per 1 base unit (CLP per USD), and
-- `observed_at` is the last scrape that read it for that day.
--
-- Written only by the scrapers' `db.writer.upsert_exchange_rate`, in the same
-- transaction as the exchange_rates upsert. The past can't be rebuilt: this
-- seeds one observation per existing exchange_rates row and fills from the
-- next scrapes on. Safe on a fresh database, and idempotent.

CREATE TABLE IF NOT EXISTS exchange_rate_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id UUID NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE CASCADE,  -- NULL = institution-wide
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL DEFAULT 'CLP',
  observed_on DATE NOT NULL,                                  -- day the rate is valid for
  rate NUMERIC(20, 8) NOT NULL CHECK (rate > 0),              -- quote units per 1 base
  source TEXT NOT NULL,                                       -- Spanish UI label of where it was read
  reported_as_of DATE,                                        -- validity date printed by the institution
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),             -- last scrape that read it that day
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (base_currency <> quote_currency)
);

-- Same nil-UUID trick as exchange_rates_scope_pair_idx; the writer's
-- ON CONFLICT names this exact expression.
CREATE UNIQUE INDEX IF NOT EXISTS exchange_rate_observations_scope_day_idx
  ON exchange_rate_observations (
    institution_id,
    COALESCE(product_id, '00000000-0000-0000-0000-000000000000'::uuid),
    base_currency,
    quote_currency,
    observed_on
  );

INSERT INTO exchange_rate_observations
  (institution_id, product_id, base_currency, quote_currency, observed_on,
   rate, source, reported_as_of, observed_at)
SELECT institution_id, product_id, base_currency, quote_currency,
       COALESCE(reported_as_of, (observed_at AT TIME ZONE 'America/Santiago')::date),
       rate, source, reported_as_of, observed_at
  FROM exchange_rates
ON CONFLICT DO NOTHING;
