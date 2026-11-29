-- V052: Automations replace description aliases and category rules.
--
-- An automation is a list of conditions on a transaction (matched all/any) and
-- a set of actions. Unlike the aliases of V035/V036, which were resolved at
-- read time, every action is MATERIALIZED on the row: the BEFORE INSERT
-- trigger applies them to each new transaction (replacing V021's
-- trg_transactions_categorize), and recompute_automations() re-applies them to
-- existing rows on demand.
--
-- Actions only fill EMPTY fields, so they never overwrite a user edit:
--   set_category           -> category_id, when NULL and not manually categorized
--   set_description        -> auto_description (display is
--                             COALESCE(custom_description, auto_description,
--                             description); the scraped text is never touched)
--   set_note               -> notes, when NULL or blank
--   mark_internal_transfer -> is_internal_transfer, when false
--   set_location           -> location_name/city/country, when the row has no
--                             location at all and location_is_manual is false
--                             (one field for ranking; scrapers never fill an
--                             automation-owned location)
-- Each target field is resolved on its own: the highest-ranked matching
-- enabled automation that sets that field wins it (rank: priority DESC,
-- created_at ASC, id ASC); the other actions of lower-ranked automations still
-- apply. Conditions are evaluated against the row as it was BEFORE this pass,
-- so one automation's action never feeds another's condition (no chaining).
--
-- Provenance: <field>_automation_id records the automation that wrote a field.
-- A field is automation-owned iff that column is non-null; recompute resets
-- only owned fields, so manual values survive. A BEFORE UPDATE trigger
-- (trg_transactions_track_manual_edits) clears a field's provenance whenever
-- an UPDATE changes the field without setting its provenance column, and marks
-- notes / the transfer flag manual (notes_is_manual,
-- internal_transfer_is_manual) so automations skip them from then on; it never
-- sets is_manually_categorized (the web routes do). Automated writes run under
-- the transaction-local GUC el_chanchito.applying_automations = 'on'.
-- A changed location column likewise drops location_automation_id (the web
-- sets location_is_manual itself). Recompute never clears a transfer flag on
-- a row an internal_transfers link points at; it only drops the provenance.
-- Previews: automation_pending_actions lists what a definition would change,
-- automation_blocked_actions says why each other action would not.
-- There is deliberately NO foreign key to
-- automations: deleting an automation must first recompute the rows it owns
-- (automation_scope -> DELETE -> recompute_automations), and ON DELETE SET
-- NULL would instead turn its values into apparently manual ones.
--
-- Matching (single source of truth, shared by the trigger, preview and
-- recompute; see automation_condition_matches for every kind):
--   text: exact = lower(btrim(a)) = lower(btrim(b)); contains / not_contains =
--   literal strpos on lower() (so % and _ match themselves); starts_with on
--   the trimmed, lowercased text. A blank needle never matches. Description
--   conditions match the RAW scraped `description`, never the display text.
--   Product context (currency, kind, institution slug) is looked up through
--   products -> accounts -> institutions.
--
-- Definitions are validated by a CHECK (automation_definition_is_valid), so a
-- malformed automation can never make the insert trigger fail a scraper write.
--
-- Data migration: every category_rules and description_aliases row becomes an
-- automation that keeps its id and created_at (so the old tie-breaks hold).
-- Priorities are renumbered 1..n in the old ORDER BY, so exact category rules
-- keep beating contains ones and amount/currency-bound aliases keep beating
-- unconditional ones, with the old priority values replaced by ranks. Rows
-- with a blank keyword never matched and are not migrated. Existing rows get
-- category provenance where their non-manual category equals what the
-- migrated rules produce, and auto_description + provenance from the migrated
-- aliases, so no category and no displayed description changes. Then the old
-- tables, functions and trigger are dropped.
--
-- Safe on a fresh database, and idempotent.

-- ---------------------------------------------------------------------------
-- Definition validation
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION automation_json_is_uuid(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(jsonb_typeof(value) = 'string'
    AND (value #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
$$;

CREATE OR REPLACE FUNCTION automation_json_is_text(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(jsonb_typeof(value) = 'string' AND btrim(value #>> '{}') <> '', false)
$$;

-- A non-empty JSON array whose every element passes `kind`
-- ('text' | 'uuid' | 'weekday').
CREATE OR REPLACE FUNCTION automation_json_is_list(value jsonb, kind text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  item jsonb;
BEGIN
  IF value IS NULL OR jsonb_typeof(value) <> 'array'
     OR jsonb_array_length(value) = 0 THEN
    RETURN false;
  END IF;
  FOR item IN SELECT jsonb_array_elements(value) LOOP
    IF NOT (CASE kind
      WHEN 'text' THEN automation_json_is_text(item)
      WHEN 'uuid' THEN automation_json_is_uuid(item)
      WHEN 'weekday' THEN jsonb_typeof(item) = 'number'
        AND (item #>> '{}')::numeric IN (1, 2, 3, 4, 5, 6, 7)
      ELSE false
    END) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

-- An optional JSON value: absent or null, or of the given type.
CREATE OR REPLACE FUNCTION automation_json_is_optional(value jsonb, json_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT value IS NULL OR jsonb_typeof(value) IN ('null', json_type)
$$;

CREATE OR REPLACE FUNCTION automation_condition_is_valid(cond jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  lo numeric;
  hi numeric;
  d_from date;
  d_to date;
BEGIN
  IF cond IS NULL OR jsonb_typeof(cond) <> 'object' THEN
    RETURN false;
  END IF;
  CASE cond->>'field'
  WHEN 'description' THEN
    RETURN (cond->>'op') IN ('exact', 'contains', 'starts_with', 'not_contains')
      AND automation_json_is_text(cond->'value');
  WHEN 'amount' THEN
    IF NOT (automation_json_is_optional(cond->'min', 'number')
            AND automation_json_is_optional(cond->'max', 'number')
            AND automation_json_is_optional(cond->'abs', 'boolean')
            AND automation_json_is_text(cond->'currency')) THEN
      RETURN false;
    END IF;
    lo := (cond->>'min')::numeric;
    hi := (cond->>'max')::numeric;
    RETURN (lo IS NOT NULL OR hi IS NOT NULL) AND (lo IS NULL OR hi IS NULL OR lo <= hi);
  WHEN 'direction' THEN
    RETURN (cond->>'value') IN ('expense', 'income');
  WHEN 'currency' THEN
    RETURN automation_json_is_list(cond->'values', 'text');
  WHEN 'product' THEN
    RETURN automation_json_is_list(cond->'values', 'uuid');
  WHEN 'institution' THEN
    RETURN automation_json_is_list(cond->'values', 'text');
  WHEN 'product_kind' THEN
    RETURN automation_json_is_list(cond->'values', 'text');
  WHEN 'date_range' THEN
    IF NOT (automation_json_is_optional(cond->'from', 'string')
            AND automation_json_is_optional(cond->'to', 'string')) THEN
      RETURN false;
    END IF;
    IF (cond->>'from') !~ '^\d{4}-\d{2}-\d{2}$' AND cond->>'from' IS NOT NULL
       OR (cond->>'to') !~ '^\d{4}-\d{2}-\d{2}$' AND cond->>'to' IS NOT NULL THEN
      RETURN false;
    END IF;
    d_from := to_date(cond->>'from', 'YYYY-MM-DD');
    d_to := to_date(cond->>'to', 'YYYY-MM-DD');
    -- to_date accepts out-of-range parts by rolling over; a round trip rejects them.
    IF to_char(d_from, 'YYYY-MM-DD') IS DISTINCT FROM cond->>'from'
       OR to_char(d_to, 'YYYY-MM-DD') IS DISTINCT FROM cond->>'to' THEN
      RETURN false;
    END IF;
    RETURN (d_from IS NOT NULL OR d_to IS NOT NULL)
      AND (d_from IS NULL OR d_to IS NULL OR d_from <= d_to);
  WHEN 'day_of_month' THEN
    IF NOT (automation_json_is_optional(cond->'from', 'number')
            AND automation_json_is_optional(cond->'to', 'number')) THEN
      RETURN false;
    END IF;
    lo := (cond->>'from')::numeric;
    hi := (cond->>'to')::numeric;
    RETURN (lo IS NOT NULL OR hi IS NOT NULL)
      AND (lo IS NULL OR (lo = trunc(lo) AND lo BETWEEN 1 AND 31))
      AND (hi IS NULL OR (hi = trunc(hi) AND hi BETWEEN 1 AND 31))
      AND (lo IS NULL OR hi IS NULL OR lo <= hi);
  WHEN 'weekday' THEN
    RETURN automation_json_is_list(cond->'values', 'weekday');
  WHEN 'location' THEN
    RETURN (cond->>'subfield') IN ('country', 'city', 'name')
      AND (cond->>'op') IN ('exact', 'contains')
      AND automation_json_is_text(cond->'value');
  WHEN 'category' THEN
    RETURN (cond->>'op') = 'is_empty'
      OR ((cond->>'op') = 'in' AND automation_json_is_list(cond->'values', 'uuid'));
  ELSE
    RETURN false;
  END CASE;
EXCEPTION
  WHEN others THEN
    RETURN false;
END;
$$;

-- set_location: an object of name / city / country, at least one, each a
-- non-blank string, no other keys.
CREATE OR REPLACE FUNCTION automation_location_is_valid(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    jsonb_typeof(value) = 'object'
    AND value <> '{}'::jsonb
    AND (value - ARRAY['name', 'city', 'country']) = '{}'::jsonb
    AND (NOT value ? 'name' OR automation_json_is_text(value->'name'))
    AND (NOT value ? 'city' OR automation_json_is_text(value->'city'))
    AND (NOT value ? 'country' OR automation_json_is_text(value->'country')),
    false)
$$;

CREATE OR REPLACE FUNCTION automation_definition_is_valid(
  match_mode text,
  conditions jsonb,
  actions jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  cond jsonb;
BEGIN
  IF match_mode IS NULL OR match_mode NOT IN ('all', 'any') THEN
    RETURN false;
  END IF;
  IF conditions IS NULL OR jsonb_typeof(conditions) <> 'array'
     OR jsonb_array_length(conditions) = 0 THEN
    RETURN false;
  END IF;
  FOR cond IN SELECT jsonb_array_elements(conditions) LOOP
    -- NULL counts as invalid: a CHECK would let a NULL through.
    IF NOT COALESCE(automation_condition_is_valid(cond), false) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN COALESCE(actions IS NOT NULL
    AND jsonb_typeof(actions) = 'object'
    AND actions <> '{}'::jsonb
    AND (actions - ARRAY['set_category', 'set_description', 'set_note',
                         'mark_internal_transfer', 'set_location']) = '{}'::jsonb
    AND (NOT actions ? 'set_category' OR automation_json_is_uuid(actions->'set_category'))
    AND (NOT actions ? 'set_description' OR automation_json_is_text(actions->'set_description'))
    AND (NOT actions ? 'set_note' OR automation_json_is_text(actions->'set_note'))
    AND (NOT actions ? 'mark_internal_transfer'
         OR actions->'mark_internal_transfer' = 'true'::jsonb)
    AND (NOT actions ? 'set_location' OR automation_location_is_valid(actions->'set_location')),
    false);
END;
$$;

COMMENT ON FUNCTION automation_definition_is_valid(text, jsonb, jsonb) IS
    'True when match_mode/conditions/actions form a well-typed automation '
    '(known condition fields with their required keys, known action keys with '
    'typed values). Backs the CHECK on automations.';

-- ---------------------------------------------------------------------------
-- Tables and columns
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS automations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL CHECK (btrim(name) <> ''),
  enabled     BOOLEAN NOT NULL DEFAULT true,
  priority    INTEGER NOT NULL DEFAULT 0,   -- higher = wins a field first
  match_mode  TEXT NOT NULL DEFAULT 'all' CHECK (match_mode IN ('all', 'any')),
  conditions  JSONB NOT NULL,
  actions     JSONB NOT NULL,
  -- UI hint only (which builder made it); never read by the matching.
  preset      TEXT CHECK (preset IN ('alias', 'category', 'internal_transfer', 'custom')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_automations_definition
    CHECK (automation_definition_is_valid(match_mode, conditions, actions))
);

CREATE INDEX IF NOT EXISTS idx_automations_rank
  ON automations (priority DESC, created_at ASC, id ASC);

COMMENT ON TABLE automations IS
    'Rules that fill empty transaction fields (category, auto_description, '
    'notes, is_internal_transfer, location) on insert and on recompute. Replaces '
    'category_rules and description_aliases (V052).';
COMMENT ON COLUMN automations.conditions IS
    'Non-empty JSON array of {field, op?, value?/values?/...} conditions; see '
    'automation_condition_matches for each field.';
COMMENT ON COLUMN automations.actions IS
    'JSON object with any of set_category (uuid), set_description (text), '
    'set_note (text), mark_internal_transfer (true), set_location '
    '({name?, city?, country?}).';

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS auto_description TEXT,
  ADD COLUMN IF NOT EXISTS category_automation_id UUID,
  ADD COLUMN IF NOT EXISTS description_automation_id UUID,
  ADD COLUMN IF NOT EXISTS notes_automation_id UUID,
  ADD COLUMN IF NOT EXISTS internal_transfer_automation_id UUID,
  ADD COLUMN IF NOT EXISTS notes_is_manual BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS internal_transfer_is_manual BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS location_automation_id UUID;

COMMENT ON COLUMN transactions.notes_is_manual IS
    'Set when notes were written by hand (trg_transactions_track_manual_edits), '
    'blank included: automations then never fill them.';
COMMENT ON COLUMN transactions.internal_transfer_is_manual IS
    'Set when is_internal_transfer was changed by hand (a transfer link '
    'included): automations then never mark it.';

COMMENT ON COLUMN transactions.auto_description IS
    'Description an automation set (set_description). Display only: '
    'COALESCE(custom_description, auto_description, description).';
COMMENT ON COLUMN transactions.category_automation_id IS
    'Automation that set category_id; NULL when unset or set by hand. No FK '
    '(see V052): deleting an automation recomputes its rows first.';
COMMENT ON COLUMN transactions.description_automation_id IS
    'Automation that set auto_description. No FK (see V052).';
COMMENT ON COLUMN transactions.notes_automation_id IS
    'Automation that set notes; NULL when unset or written by hand. No FK.';
COMMENT ON COLUMN transactions.internal_transfer_automation_id IS
    'Automation that set is_internal_transfer; NULL when unset, set by hand or '
    'by a scraper. No FK.';
COMMENT ON COLUMN transactions.location_automation_id IS
    'Automation that set location_name/city/country (set_location); NULL when '
    'unset, scraped or set by hand. No FK.';

CREATE INDEX IF NOT EXISTS idx_transactions_category_automation
  ON transactions (category_automation_id) WHERE category_automation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_description_automation
  ON transactions (description_automation_id) WHERE description_automation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_notes_automation
  ON transactions (notes_automation_id) WHERE notes_automation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_internal_transfer_automation
  ON transactions (internal_transfer_automation_id)
  WHERE internal_transfer_automation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transactions_location_automation
  ON transactions (location_automation_id) WHERE location_automation_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Matching
-- ---------------------------------------------------------------------------

-- Case-insensitive text test shared by description and location conditions.
CREATE OR REPLACE FUNCTION automation_text_matches(haystack text, op text, needle text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN haystack IS NULL OR needle IS NULL OR btrim(needle) = '' THEN false
    WHEN op = 'exact' THEN lower(btrim(haystack)) = lower(btrim(needle))
    WHEN op = 'contains' THEN strpos(lower(haystack), lower(needle)) > 0
    WHEN op = 'starts_with' THEN starts_with(lower(btrim(haystack)), lower(btrim(needle)))
    WHEN op = 'not_contains' THEN strpos(lower(haystack), lower(needle)) = 0
    ELSE false
  END
$$;

-- Whether one JSON array of strings holds `value`, ignoring case.
CREATE OR REPLACE FUNCTION automation_list_has(list jsonb, needle text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT needle IS NOT NULL AND jsonb_typeof(list) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(list) AS e(item)
    WHERE lower(e.item) = lower(needle)
  )
$$;

CREATE OR REPLACE FUNCTION automation_condition_matches(
  cond jsonb,
  t transactions,
  product_currency text,
  product_kind text,
  institution_slug text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  amt numeric;
  dom integer;
BEGIN
  CASE cond->>'field'
  WHEN 'description' THEN
    RETURN automation_text_matches(t.description, cond->>'op', cond->>'value');
  WHEN 'amount' THEN
    -- Bounds are inclusive and on the SIGNED amount unless abs is true; they
    -- apply only to rows in the condition's currency (V036 semantics).
    IF cond->>'currency' IS NOT NULL
       AND upper(cond->>'currency') IS DISTINCT FROM upper(product_currency) THEN
      RETURN false;
    END IF;
    amt := CASE WHEN COALESCE((cond->>'abs')::boolean, false)
                THEN abs(t.amount) ELSE t.amount END;
    RETURN (cond->>'min' IS NULL OR amt >= (cond->>'min')::numeric)
       AND (cond->>'max' IS NULL OR amt <= (cond->>'max')::numeric);
  WHEN 'direction' THEN
    RETURN CASE cond->>'value'
      WHEN 'expense' THEN t.amount < 0
      WHEN 'income' THEN t.amount > 0
      ELSE false
    END;
  WHEN 'currency' THEN
    RETURN automation_list_has(cond->'values', product_currency);
  WHEN 'product' THEN
    RETURN automation_list_has(cond->'values', t.product_id::text);
  WHEN 'institution' THEN
    RETURN automation_list_has(cond->'values', institution_slug);
  WHEN 'product_kind' THEN
    RETURN automation_list_has(cond->'values', product_kind);
  WHEN 'date_range' THEN
    RETURN (cond->>'from' IS NULL OR t.transaction_date >= (cond->>'from')::date)
       AND (cond->>'to' IS NULL OR t.transaction_date <= (cond->>'to')::date);
  WHEN 'day_of_month' THEN
    dom := extract(day FROM t.transaction_date);
    -- ::numeric, not ::integer: JSON may hold 5.0, which ::integer rejects.
    RETURN (cond->>'from' IS NULL OR dom >= (cond->>'from')::numeric)
       AND (cond->>'to' IS NULL OR dom <= (cond->>'to')::numeric);
  WHEN 'weekday' THEN
    RETURN EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(cond->'values') AS w(day)
      WHERE w.day::numeric = extract(isodow FROM t.transaction_date)
    );
  WHEN 'location' THEN
    RETURN automation_text_matches(
      CASE cond->>'subfield'
        WHEN 'country' THEN t.location_country
        WHEN 'city' THEN t.location_city
        WHEN 'name' THEN t.location_name
      END,
      cond->>'op',
      cond->>'value'
    );
  WHEN 'category' THEN
    RETURN CASE cond->>'op'
      WHEN 'is_empty' THEN t.category_id IS NULL
      WHEN 'in' THEN automation_list_has(cond->'values', t.category_id::text)
      ELSE false
    END;
  ELSE
    RETURN false;
  END CASE;
END;
$$;

COMMENT ON FUNCTION automation_condition_matches(jsonb, transactions, text, text, text) IS
    'One automation condition against a transaction and its product context. '
    'Fields: description {op exact|contains|starts_with|not_contains, value}; '
    'amount {min?, max?, currency, abs?}; direction {value expense|income}; '
    'currency/institution/product_kind {values text[]}; product {values uuid[]}; '
    'date_range {from?, to?} (ISO dates, inclusive); day_of_month {from?, to?} '
    '(1..31, inclusive); weekday {values ISO 1..7}; location {subfield '
    'country|city|name, op exact|contains, value}; category {op is_empty | in '
    'with values uuid[]}. Text compares ignore case; unknown fields never match.';

CREATE OR REPLACE FUNCTION automation_conditions_match(
  match_mode text,
  conditions jsonb,
  t transactions,
  product_currency text,
  product_kind text,
  institution_slug text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  cond jsonb;
  matched boolean;
BEGIN
  IF jsonb_typeof(conditions) <> 'array' OR jsonb_array_length(conditions) = 0 THEN
    RETURN false;
  END IF;
  FOR cond IN SELECT jsonb_array_elements(conditions) LOOP
    matched := COALESCE(
      automation_condition_matches(cond, t, product_currency, product_kind, institution_slug),
      false
    );
    IF match_mode = 'any' AND matched THEN
      RETURN true;
    ELSIF match_mode <> 'any' AND NOT matched THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN match_mode <> 'any';
END;
$$;

-- The product context a condition reads: (currency, kind, institution slug).
CREATE OR REPLACE FUNCTION automation_product_context(
  product_id uuid,
  OUT product_currency text,
  OUT product_kind text,
  OUT institution_slug text
)
LANGUAGE sql
STABLE
AS $$
  SELECT p.currency, p.kind, i.slug
  FROM products p
  JOIN accounts a ON a.id = p.account_id
  JOIN institutions i ON i.id = a.institution_id
  WHERE p.id = automation_product_context.product_id
$$;

-- An automation definition (saved or not) against a transaction. Preview
-- calls this with an unsaved definition; it ignores `enabled`.
CREATE OR REPLACE FUNCTION automation_definition_matches(
  match_mode text,
  conditions jsonb,
  t transactions
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  ctx record;
BEGIN
  SELECT * INTO ctx FROM automation_product_context(t.product_id);
  RETURN automation_conditions_match(
    match_mode, conditions, t,
    ctx.product_currency, ctx.product_kind, ctx.institution_slug
  );
END;
$$;

CREATE OR REPLACE FUNCTION automation_matches(a automations, t transactions)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT a.enabled AND automation_definition_matches(a.match_mode, a.conditions, t)
$$;

COMMENT ON FUNCTION automation_matches(automations, transactions) IS
    'Whether an enabled automation''s conditions hold for the transaction '
    '(match_mode all = AND, any = OR). Disabled automations never match.';

-- ---------------------------------------------------------------------------
-- Applying
-- ---------------------------------------------------------------------------

-- Set while automations write rows, so the provenance trigger below can tell
-- their writes from manual ones.
CREATE OR REPLACE FUNCTION automation_set_applying(on_off boolean)
RETURNS text
LANGUAGE sql
AS $$
  SELECT set_config('el_chanchito.applying_automations',
                    CASE WHEN on_off THEN 'on' ELSE 'off' END, true)
$$;

-- Whether the row has no location at all (the only state set_location fills).
CREATE OR REPLACE FUNCTION automation_location_is_empty(t transactions)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT t.location_name IS NULL AND t.location_city IS NULL
    AND t.location_country IS NULL AND t.location_latitude IS NULL
    AND t.location_longitude IS NULL
$$;

-- The ranking loop behind apply_automations and previews. `candidate`, when
-- given, joins the enabled automations as if saved (an unsaved or edited
-- definition), replacing the stored row with the same id.
CREATE OR REPLACE FUNCTION automation_apply_ranked(
  t transactions,
  candidate automations DEFAULT NULL
)
RETURNS transactions
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  orig transactions := t;
  ctx record;
  a automations;
  want_category boolean := t.category_id IS NULL AND NOT t.is_manually_categorized;
  want_description boolean := t.auto_description IS NULL;
  want_note boolean := (t.notes IS NULL OR btrim(t.notes) = '') AND NOT t.notes_is_manual;
  want_transfer boolean := NOT t.is_internal_transfer AND NOT t.internal_transfer_is_manual;
  want_location boolean := automation_location_is_empty(t) AND NOT t.location_is_manual;
  category uuid;
BEGIN
  IF NOT (want_category OR want_description OR want_note OR want_transfer
          OR want_location) THEN
    RETURN t;
  END IF;
  SELECT * INTO ctx FROM automation_product_context(t.product_id);

  FOR a IN
    SELECT ranked.* FROM (
      SELECT * FROM automations s
      WHERE s.enabled AND s.id IS DISTINCT FROM candidate.id
      UNION ALL
      SELECT (candidate).* WHERE candidate.id IS NOT NULL
    ) ranked
    ORDER BY ranked.priority DESC, ranked.created_at ASC, ranked.id ASC
  LOOP
    CONTINUE WHEN NOT (
      (want_category AND a.actions ? 'set_category')
      OR (want_description AND a.actions ? 'set_description')
      OR (want_note AND a.actions ? 'set_note')
      OR (want_transfer AND a.actions ? 'mark_internal_transfer')
      OR (want_location AND a.actions ? 'set_location')
    );
    CONTINUE WHEN NOT automation_conditions_match(
      a.match_mode, a.conditions, orig,
      ctx.product_currency, ctx.product_kind, ctx.institution_slug
    );

    IF want_category AND a.actions ? 'set_category' THEN
      category := (a.actions->>'set_category')::uuid;
      -- A deleted category is skipped, so a stale automation can never fail
      -- an insert on the foreign key; a lower-ranked one may still apply.
      IF EXISTS (SELECT 1 FROM categories c WHERE c.id = category) THEN
        t.category_id := category;
        t.category_automation_id := a.id;
        want_category := false;
      END IF;
    END IF;
    IF want_description AND a.actions ? 'set_description' THEN
      t.auto_description := a.actions->>'set_description';
      t.description_automation_id := a.id;
      want_description := false;
    END IF;
    IF want_note AND a.actions ? 'set_note' THEN
      t.notes := a.actions->>'set_note';
      t.notes_automation_id := a.id;
      want_note := false;
    END IF;
    IF want_transfer AND a.actions ? 'mark_internal_transfer' THEN
      t.is_internal_transfer := true;
      t.internal_transfer_automation_id := a.id;
      want_transfer := false;
    END IF;
    IF want_location AND a.actions ? 'set_location' THEN
      t.location_name := a.actions->'set_location'->>'name';
      t.location_city := a.actions->'set_location'->>'city';
      t.location_country := a.actions->'set_location'->>'country';
      t.location_automation_id := a.id;
      want_location := false;
    END IF;

    EXIT WHEN NOT (want_category OR want_description OR want_note OR want_transfer
                   OR want_location);
  END LOOP;
  RETURN t;
END;
$$;

CREATE OR REPLACE FUNCTION apply_automations(t transactions)
RETURNS transactions
LANGUAGE sql
STABLE
AS $$
  SELECT automation_apply_ranked(t)
$$;

COMMENT ON FUNCTION apply_automations(transactions) IS
    'The row with every EMPTY field (category_id when NULL and not manual, '
    'auto_description when NULL, notes when blank and not notes_is_manual, '
    'is_internal_transfer when false and not internal_transfer_is_manual, the '
    'location when it has none and is not location_is_manual) filled by the '
    'highest-ranked matching enabled automation that sets it (priority desc, '
    'created_at, id), with its provenance column. Conditions see the row as '
    'passed in. Writes nothing.';

CREATE OR REPLACE FUNCTION apply_automations_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.deleted_at IS NULL THEN
    NEW := apply_automations(NEW);
  END IF;
  RETURN NEW;
END;
$$;

-- A manual UPDATE of a tracked field drops its provenance (and, for notes and
-- the transfer flag, marks it manual so automations leave it alone). A write
-- is automated when it sets the provenance column itself in the same UPDATE,
-- or runs under el_chanchito.applying_automations. Other columns (billing
-- status, soft delete) never trip it.
CREATE OR REPLACE FUNCTION automation_track_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('el_chanchito.applying_automations', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.category_id IS DISTINCT FROM OLD.category_id
     AND NEW.category_automation_id IS NOT DISTINCT FROM OLD.category_automation_id THEN
    NEW.category_automation_id := NULL;
  END IF;
  IF NEW.auto_description IS DISTINCT FROM OLD.auto_description
     AND NEW.description_automation_id IS NOT DISTINCT FROM OLD.description_automation_id THEN
    NEW.description_automation_id := NULL;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes
     AND NEW.notes_automation_id IS NOT DISTINCT FROM OLD.notes_automation_id THEN
    NEW.notes_automation_id := NULL;
    NEW.notes_is_manual := true;
  END IF;
  IF NEW.is_internal_transfer IS DISTINCT FROM OLD.is_internal_transfer
     AND NEW.internal_transfer_automation_id
         IS NOT DISTINCT FROM OLD.internal_transfer_automation_id THEN
    NEW.internal_transfer_automation_id := NULL;
    NEW.internal_transfer_is_manual := true;
  END IF;
  -- location_is_manual is the caller's to set (the web PATCH route does).
  IF (NEW.location_name, NEW.location_city, NEW.location_country,
      NEW.location_latitude, NEW.location_longitude)
     IS DISTINCT FROM
     (OLD.location_name, OLD.location_city, OLD.location_country,
      OLD.location_latitude, OLD.location_longitude)
     AND NEW.location_automation_id IS NOT DISTINCT FROM OLD.location_automation_id THEN
    NEW.location_automation_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Whether an internal_transfers row links the transaction (either side, V028).
CREATE OR REPLACE FUNCTION automation_is_transfer_linked(txn_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1 FROM internal_transfers it
    WHERE it.from_transaction_id = txn_id OR it.to_transaction_id = txn_id
  )
$$;

-- The row with every automation-owned field reset to empty and its provenance
-- cleared; fields without provenance (manual, scraper-set) are kept. A value
-- the user has since taken over (manual category or location, a transfer
-- link) stays and only loses its provenance.
CREATE OR REPLACE FUNCTION automation_reset_owned(t transactions)
RETURNS transactions
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF t.category_automation_id IS NOT NULL THEN
    IF NOT t.is_manually_categorized THEN
      t.category_id := NULL;
    END IF;
    t.category_automation_id := NULL;
  END IF;
  IF t.description_automation_id IS NOT NULL THEN
    t.auto_description := NULL;
    t.description_automation_id := NULL;
  END IF;
  IF t.notes_automation_id IS NOT NULL THEN
    t.notes := NULL;
    t.notes_automation_id := NULL;
  END IF;
  IF t.internal_transfer_automation_id IS NOT NULL THEN
    IF NOT automation_is_transfer_linked(t.id) THEN
      t.is_internal_transfer := false;
    END IF;
    t.internal_transfer_automation_id := NULL;
  END IF;
  IF t.location_automation_id IS NOT NULL THEN
    IF NOT t.location_is_manual THEN
      t.location_name := NULL;
      t.location_city := NULL;
      t.location_country := NULL;
    END IF;
    t.location_automation_id := NULL;
  END IF;
  RETURN t;
END;
$$;

CREATE OR REPLACE FUNCTION recompute_automations(txn_ids uuid[] DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  candidate_id uuid;
  r transactions;
  fresh transactions;
  changed integer := 0;
  previous text := current_setting('el_chanchito.applying_automations', true);
BEGIN
  PERFORM automation_set_applying(true);
  -- Only rows with something owned or something an automation could fill;
  -- each one is locked on its own, never the whole table.
  FOR candidate_id IN
    SELECT id FROM transactions
    WHERE deleted_at IS NULL
      AND (txn_ids IS NULL OR id = ANY(txn_ids))
      AND (
        category_automation_id IS NOT NULL
        OR description_automation_id IS NOT NULL
        OR notes_automation_id IS NOT NULL
        OR internal_transfer_automation_id IS NOT NULL
        OR location_automation_id IS NOT NULL
        OR (category_id IS NULL AND NOT is_manually_categorized)
        OR auto_description IS NULL
        OR ((notes IS NULL OR btrim(notes) = '') AND NOT notes_is_manual)
        OR (NOT is_internal_transfer AND NOT internal_transfer_is_manual)
        OR (location_name IS NULL AND location_city IS NULL
            AND location_country IS NULL AND location_latitude IS NULL
            AND NOT location_is_manual)
      )
    ORDER BY id
  LOOP
    SELECT * INTO r FROM transactions
    WHERE id = candidate_id AND deleted_at IS NULL
    FOR UPDATE;
    CONTINUE WHEN NOT FOUND;
    fresh := apply_automations(automation_reset_owned(r));
    IF (fresh.category_id, fresh.category_automation_id,
        fresh.auto_description, fresh.description_automation_id,
        fresh.notes, fresh.notes_automation_id,
        fresh.is_internal_transfer, fresh.internal_transfer_automation_id,
        fresh.location_name, fresh.location_city, fresh.location_country,
        fresh.location_automation_id)
       IS DISTINCT FROM
       (r.category_id, r.category_automation_id,
        r.auto_description, r.description_automation_id,
        r.notes, r.notes_automation_id,
        r.is_internal_transfer, r.internal_transfer_automation_id,
        r.location_name, r.location_city, r.location_country,
        r.location_automation_id) THEN
      UPDATE transactions SET
        category_id = fresh.category_id,
        category_automation_id = fresh.category_automation_id,
        auto_description = fresh.auto_description,
        description_automation_id = fresh.description_automation_id,
        notes = fresh.notes,
        notes_automation_id = fresh.notes_automation_id,
        is_internal_transfer = fresh.is_internal_transfer,
        internal_transfer_automation_id = fresh.internal_transfer_automation_id,
        location_name = fresh.location_name,
        location_city = fresh.location_city,
        location_country = fresh.location_country,
        location_automation_id = fresh.location_automation_id,
        updated_at = now()
      WHERE id = r.id;
      changed := changed + 1;
    END IF;
  END LOOP;
  PERFORM set_config('el_chanchito.applying_automations', COALESCE(previous, ''), true);
  RETURN changed;
END;
$$;

COMMENT ON FUNCTION recompute_automations(uuid[]) IS
    'Re-applies automations to the given non-deleted transactions (NULL = all): '
    'resets every automation-owned field, then applies afresh. Never touches a '
    'field without provenance. Locks one row at a time. Returns how many rows '
    'changed.';

-- The rows an edit or delete of one automation can change: those it owns any
-- field of, plus the non-deleted rows its current definition matches.
-- Edit: UPDATE the automation, then recompute_automations(automation_scope(id)).
-- Delete: scope := automation_scope(id), DELETE it, then recompute(scope).
CREATE OR REPLACE FUNCTION automation_scope(target_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(array_agg(t.id ORDER BY t.id), '{}')
  FROM transactions t
  WHERE t.deleted_at IS NULL
    AND (
      t.category_automation_id = target_id
      OR t.description_automation_id = target_id
      OR t.notes_automation_id = target_id
      OR t.internal_transfer_automation_id = target_id
      OR t.location_automation_id = target_id
      OR EXISTS (
        SELECT 1 FROM automations a
        WHERE a.id = target_id AND automation_matches(a, t)
      )
    )
$$;

-- For each action of a definition, what a recompute would do on the row if it
-- were saved (enabled, at `priority`; as `self_id` when editing, replacing
-- that row). A JSON array, in action order (set_category, set_description,
-- set_note, mark_internal_transfer, set_location), of
--   {action, pending: true}  the row would change
--   {action, pending: false, reason, automation_id?, automation_name?,
--    automation_priority?}
-- with reason, exactly one per action:
--   no_match         the definition does not match the row
--   outranked        another enabled matching automation wins the field
--                    (its id, name and priority are given)
--   same_value       the row already has that value
--   overridden_by_custom_description  set_description would win, but the
--                    row's custom_description is what is shown
--   manual           the user set the field (is_manually_categorized,
--                    notes_is_manual, internal_transfer_is_manual,
--                    location_is_manual, or an auto_description written by hand)
--   not_empty        the field holds a value nobody automated (legacy or
--                    scraped category, scraper or transfer-link flag, scraped
--                    location, notes)
--   missing_category set_category names a category that no longer exists
CREATE OR REPLACE FUNCTION automation_action_outcomes(
  match_mode text,
  conditions jsonb,
  actions jsonb,
  priority integer,
  t transactions,
  self_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  candidate automations;
  base transactions;
  fresh transactions;
  matched boolean;
  key text;
  winner uuid;
  won boolean;
  same boolean;
  taken_reason text;
  item jsonb;
  outcomes jsonb := '[]'::jsonb;
  rival record;
BEGIN
  candidate.id := COALESCE(self_id, '00000000-0000-0000-0000-000000000000'::uuid);
  candidate.name := 'preview';
  candidate.enabled := true;
  candidate.priority := priority;
  candidate.match_mode := match_mode;
  candidate.conditions := conditions;
  candidate.actions := actions;
  -- A new definition ranks as if saved now: after older ones of its priority.
  candidate.created_at := COALESCE(
    (SELECT a.created_at FROM automations a WHERE a.id = self_id), now()
  );
  candidate.updated_at := candidate.created_at;
  matched := automation_definition_matches(match_mode, conditions, t);
  base := automation_reset_owned(t);
  fresh := automation_apply_ranked(base, candidate);

  FOREACH key IN ARRAY ARRAY['set_category', 'set_description', 'set_note',
                             'mark_internal_transfer', 'set_location'] LOOP
    CONTINUE WHEN NOT actions ? key;
    CASE key
    WHEN 'set_category' THEN
      winner := fresh.category_automation_id;
      same := fresh.category_id IS NOT DISTINCT FROM t.category_id;
      taken_reason := CASE
        WHEN base.is_manually_categorized THEN 'manual'
        WHEN base.category_id IS NOT NULL THEN 'not_empty'
        ELSE 'missing_category'
      END;
    WHEN 'set_description' THEN
      winner := fresh.description_automation_id;
      same := fresh.auto_description IS NOT DISTINCT FROM t.auto_description;
      taken_reason := 'manual';
    WHEN 'set_note' THEN
      winner := fresh.notes_automation_id;
      same := fresh.notes IS NOT DISTINCT FROM t.notes;
      taken_reason := CASE WHEN base.notes_is_manual THEN 'manual' ELSE 'not_empty' END;
    WHEN 'mark_internal_transfer' THEN
      winner := fresh.internal_transfer_automation_id;
      same := fresh.is_internal_transfer IS NOT DISTINCT FROM t.is_internal_transfer;
      taken_reason := CASE
        WHEN base.internal_transfer_is_manual THEN 'manual' ELSE 'not_empty'
      END;
    WHEN 'set_location' THEN
      winner := fresh.location_automation_id;
      same := (fresh.location_name, fresh.location_city, fresh.location_country)
              IS NOT DISTINCT FROM (t.location_name, t.location_city, t.location_country);
      taken_reason := CASE WHEN base.location_is_manual THEN 'manual' ELSE 'not_empty' END;
    END CASE;
    won := winner = candidate.id;

    item := jsonb_build_object('action', key);
    IF NOT matched THEN
      item := item || '{"pending": false, "reason": "no_match"}';
    ELSIF won AND same THEN
      item := item || '{"pending": false, "reason": "same_value"}';
    ELSIF won AND key = 'set_description' AND t.custom_description IS NOT NULL THEN
      item := item || '{"pending": false, "reason": "overridden_by_custom_description"}';
    ELSIF won THEN
      item := item || '{"pending": true}';
    ELSIF winner IS NOT NULL THEN
      SELECT a.id, a.name, a.priority INTO rival FROM automations a WHERE a.id = winner;
      item := item || jsonb_build_object(
        'pending', false, 'reason', 'outranked', 'automation_id', winner,
        'automation_name', rival.name, 'automation_priority', rival.priority);
    ELSE
      item := item || jsonb_build_object('pending', false, 'reason', taken_reason);
    END IF;
    outcomes := outcomes || jsonb_build_array(item);
  END LOOP;
  RETURN outcomes;
END;
$$;

-- The action keys a recompute would change on the row if this definition were
-- saved (see automation_action_outcomes).
CREATE OR REPLACE FUNCTION automation_pending_actions(
  match_mode text,
  conditions jsonb,
  actions jsonb,
  priority integer,
  t transactions,
  self_id uuid DEFAULT NULL
)
RETURNS text[]
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(array_agg(o->>'action' ORDER BY n), '{}')
  FROM jsonb_array_elements(
    automation_action_outcomes(match_mode, conditions, actions, priority, t, self_id)
  ) WITH ORDINALITY AS e(o, n)
  WHERE (o->>'pending')::boolean
$$;

-- The actions a definition would NOT change on the row, each with its reason
-- (see automation_action_outcomes); the `pending` key is left out.
CREATE OR REPLACE FUNCTION automation_blocked_actions(
  match_mode text,
  conditions jsonb,
  actions jsonb,
  priority integer,
  t transactions,
  self_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(jsonb_agg(o - 'pending' ORDER BY n), '[]'::jsonb)
  FROM jsonb_array_elements(
    automation_action_outcomes(match_mode, conditions, actions, priority, t, self_id)
  ) WITH ORDINALITY AS e(o, n)
  WHERE NOT (o->>'pending')::boolean
$$;

-- ---------------------------------------------------------------------------
-- Data migration from category_rules and description_aliases
-- ---------------------------------------------------------------------------

-- Priorities are renumbered 1..n by the old ORDER BY (best = highest), which
-- keeps each old ranking exactly with no offset arithmetic to overflow.
DO $$
BEGIN
  IF to_regclass('public.category_rules') IS NOT NULL THEN
    INSERT INTO automations
      (id, name, enabled, priority, match_mode, conditions, actions, preset,
       created_at, updated_at)
    SELECT
      r.id,
      btrim(r.keyword) || ' → ' || c.name,
      true,
      row_number() OVER (
        ORDER BY (r.match_type = 'exact') ASC, r.priority ASC,
                 r.created_at DESC, r.id DESC
      )::integer,
      'all',
      jsonb_build_array(jsonb_build_object(
        'field', 'description',
        'op', CASE WHEN r.match_type = 'exact' THEN 'exact' ELSE 'contains' END,
        'value', r.keyword
      )),
      jsonb_build_object('set_category', r.category_id::text),
      'category',
      r.created_at,
      r.created_at
    FROM category_rules r
    JOIN categories c ON c.id = r.category_id
    WHERE btrim(r.keyword) <> ''
    ON CONFLICT (id) DO NOTHING;
  END IF;

  IF to_regclass('public.description_aliases') IS NOT NULL THEN
    INSERT INTO automations
      (id, name, enabled, priority, match_mode, conditions, actions, preset,
       created_at, updated_at)
    SELECT
      d.id,
      btrim(d.match_description) || ' → ' || d.alias,
      true,
      row_number() OVER (
        ORDER BY (d.amount_min IS NOT NULL OR d.amount_max IS NOT NULL
                  OR d.currency IS NOT NULL) ASC,
                 d.priority ASC, d.created_at DESC, d.id DESC
      )::integer,
      'all',
      jsonb_build_array(jsonb_build_object(
        'field', 'description',
        'op', CASE WHEN d.match_type = 'exact' THEN 'exact' ELSE 'contains' END,
        'value', d.match_description
      ))
      || CASE
        WHEN d.amount_min IS NOT NULL OR d.amount_max IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object(
            'field', 'amount',
            'min', d.amount_min,
            'max', d.amount_max,
            'currency', d.currency,
            'abs', false
          ))
        WHEN d.currency IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object(
            'field', 'currency',
            'values', jsonb_build_array(d.currency)
          ))
        ELSE '[]'::jsonb
      END,
      jsonb_build_object('set_description', d.alias),
      'alias',
      d.created_at,
      d.updated_at
    FROM description_aliases d
    WHERE btrim(d.match_description) <> ''
      AND btrim(d.alias) <> ''
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

-- Provenance for categories the old rules assigned, and auto_description for
-- every row an alias used to relabel at read time. Soft-deleted rows too: a
-- scraper may restore one, and its display must not change. updated_at is
-- left alone: nothing the user sees changes.
DO $$
DECLARE
  r transactions;
  probe transactions;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM automations) THEN
    RETURN;
  END IF;
  PERFORM automation_set_applying(true);
  FOR r IN
    SELECT * FROM transactions
    WHERE category_automation_id IS NULL AND description_automation_id IS NULL
  LOOP
    probe := r;
    probe.category_id := NULL;
    probe := apply_automations(probe);
    IF (r.category_id IS NOT NULL AND NOT r.is_manually_categorized
        AND probe.category_id = r.category_id)
       OR probe.auto_description IS NOT NULL THEN
      UPDATE transactions SET
        category_automation_id = CASE
          WHEN r.category_id IS NOT NULL AND NOT r.is_manually_categorized
               AND probe.category_id = r.category_id
          THEN probe.category_automation_id
        END,
        auto_description = probe.auto_description,
        description_automation_id = probe.description_automation_id
      WHERE id = r.id;
    END IF;
  END LOOP;
  PERFORM automation_set_applying(false);
END $$;

-- ---------------------------------------------------------------------------
-- Replace the V021 trigger and drop the old objects
-- ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS trg_transactions_categorize ON transactions;
DROP FUNCTION IF EXISTS categorize_new_transaction();
DROP FUNCTION IF EXISTS category_for_description(TEXT);
DROP FUNCTION IF EXISTS alias_for_transaction(TEXT, NUMERIC, TEXT);
DROP TABLE IF EXISTS category_rules;
DROP TABLE IF EXISTS description_aliases;

CREATE OR REPLACE TRIGGER trg_transactions_apply_automations
  BEFORE INSERT ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION apply_automations_on_insert();

CREATE OR REPLACE TRIGGER trg_transactions_track_manual_edits
  BEFORE UPDATE OF category_id, auto_description, notes, is_internal_transfer,
    location_name, location_city, location_country, location_latitude,
    location_longitude
  ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION automation_track_manual_edits();
