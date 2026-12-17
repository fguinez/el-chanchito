-- V059: An assigned rubro for transactions whose source reported no merchant
-- category code (MCC), set by hand or by an automation.
--
-- 1. transactions.assigned_merchant_category_code: a rubro picked from the
--    fixed taxonomy (V055, V056, V058) for a row the scraper left without a
--    merchant_category_code. Same 4-digit CHECK as the source column, and it
--    must be a known code (merchant_category_code_is_known: a
--    merchant_category_codes row or a 3000-3999 brand code). A trigger
--    rejects setting or changing it to an unknown code, or on a row that
--    already has a source code; a stored value that is no longer active never
--    blocks other updates. The scraper writer still fills only
--    merchant_category_code (while NULL) and never touches this column.
--
-- 2. Provenance, as V052 does for every automation-owned field:
--    assigned_merchant_category_automation_id names the automation that set
--    it (no FK; indexed like the others), and a manual change (set or clear)
--    drops it and sets assigned_merchant_category_is_manual, so automations
--    never fill or override the user's choice from then on.
--
-- 3. The effective rubro is transaction_merchant_category(t):
--    COALESCE(merchant_category_code, assigned_merchant_category_code). The
--    source code always wins; the assigned one only fills the gap. Every
--    rubro reader uses this function (or the web's shared expression over
--    it). When a later scrape fills the source code, it becomes the effective
--    rubro and the assigned value stays stored, inactive: recompute keeps an
--    automation's value (and its provenance) on such a row instead of
--    clearing it.
--
-- 4. Automations: the condition {field: "merchant_category_code", values}
--    now matches the effective rubro (still on the row as it was before the
--    pass, so no chaining). A new action set_merchant_category (one known
--    code, as a 4-digit string) fills the assigned column only on a row with
--    no source code, no assigned code and no manual choice. The definition
--    CHECK validates its shape; a trigger on automations rejects an unknown
--    code. Previews report a blocked set_merchant_category with reason
--    source_code (the source reported a code), manual, not_empty, outranked,
--    same_value, no_match or unknown_merchant_category (the code is no
--    longer known; the action is skipped so an insert never fails).
--
-- Every replaced function keeps its signature (V052, V053, V055); only the
-- rubro parts of their bodies change. Stored automations stay valid, and no
-- data changes. Idempotent.

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS assigned_merchant_category_code text,
  ADD COLUMN IF NOT EXISTS assigned_merchant_category_automation_id uuid,
  ADD COLUMN IF NOT EXISTS assigned_merchant_category_is_manual boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'transactions_assigned_merchant_category_code_format'
  ) THEN
    ALTER TABLE transactions
      ADD CONSTRAINT transactions_assigned_merchant_category_code_format
      CHECK (assigned_merchant_category_code ~ '^[0-9]{4}$');
  END IF;
END;
$$;

COMMENT ON COLUMN transactions.assigned_merchant_category_code IS
    'Rubro (4-digit MCC, a known code) assigned by hand or by an automation '
    '(set_merchant_category) to a row whose source reported none. Effective '
    'rubro: transaction_merchant_category(), where the source code wins.';
COMMENT ON COLUMN transactions.assigned_merchant_category_automation_id IS
    'Automation that set assigned_merchant_category_code '
    '(set_merchant_category); NULL when unset or set by hand. No FK.';
COMMENT ON COLUMN transactions.assigned_merchant_category_is_manual IS
    'Set when assigned_merchant_category_code was set or cleared by hand '
    '(trg_transactions_track_manual_edits): automations then never fill it.';

CREATE INDEX IF NOT EXISTS idx_transactions_assigned_merchant_category_automation
  ON transactions (assigned_merchant_category_automation_id)
  WHERE assigned_merchant_category_automation_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION merchant_category_code_is_known(mcc text)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(mcc ~ '^[0-9]{4}$' AND (
    mcc BETWEEN '3000' AND '3999'
    OR EXISTS (SELECT 1 FROM merchant_category_codes c WHERE c.code = mcc)
  ), false)
$$;

COMMENT ON FUNCTION merchant_category_code_is_known(text) IS
    'True for a code a rubro can be assigned from: a merchant_category_codes '
    'row or a 3000-3999 brand code (V058 groups them under viajes). False for '
    'NULL or a malformed code.';

CREATE OR REPLACE FUNCTION transaction_merchant_category(t transactions)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(t.merchant_category_code, t.assigned_merchant_category_code)
$$;

COMMENT ON FUNCTION transaction_merchant_category(transactions) IS
    'The effective rubro of a transaction: the MCC its source reported, else '
    'the assigned one. The single definition every rubro reader uses.';

-- An assigned code must be known, and only a row without a source code may
-- take a new one. Checked on change only, so an inactive stored value never
-- blocks an unrelated update.
CREATE OR REPLACE FUNCTION transaction_check_assigned_merchant_category()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.assigned_merchant_category_code
         IS NOT DISTINCT FROM OLD.assigned_merchant_category_code THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.assigned_merchant_category_code IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.merchant_category_code IS NOT NULL THEN
    RAISE EXCEPTION 'transaction % has a source merchant category code; its assigned one cannot change', NEW.id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'chk_transactions_assigned_merchant_category';
  END IF;
  IF NEW.assigned_merchant_category_code IS NOT NULL
     AND NOT merchant_category_code_is_known(NEW.assigned_merchant_category_code) THEN
    RAISE EXCEPTION 'unknown merchant category code: %', NEW.assigned_merchant_category_code
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'chk_transactions_assigned_merchant_category';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_transactions_check_assigned_merchant_category
  BEFORE INSERT OR UPDATE OF assigned_merchant_category_code ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION transaction_check_assigned_merchant_category();

-- ---------------------------------------------------------------------------
-- Definition validation
-- ---------------------------------------------------------------------------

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
                         'mark_internal_transfer', 'set_location',
                         'set_merchant_category']) = '{}'::jsonb
    AND (NOT actions ? 'set_category' OR automation_json_is_uuid(actions->'set_category'))
    AND (NOT actions ? 'set_description' OR automation_json_is_text(actions->'set_description'))
    AND (NOT actions ? 'set_note' OR automation_json_is_text(actions->'set_note'))
    AND (NOT actions ? 'mark_internal_transfer'
         OR actions->'mark_internal_transfer' = 'true'::jsonb)
    AND (NOT actions ? 'set_location' OR automation_location_is_valid(actions->'set_location'))
    -- Known-ness reads a table, so trg_automations_check_merchant_category checks it.
    AND (NOT actions ? 'set_merchant_category'
         OR (jsonb_typeof(actions->'set_merchant_category') = 'string'
             AND (actions->>'set_merchant_category') ~ '^[0-9]{4}$')),
    false);
END;
$$;

CREATE OR REPLACE FUNCTION automation_check_merchant_category()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.actions ? 'set_merchant_category'
     AND NOT merchant_category_code_is_known(NEW.actions->>'set_merchant_category') THEN
    RAISE EXCEPTION 'unknown merchant category code: %', NEW.actions->>'set_merchant_category'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_automations_check_merchant_category
  BEFORE INSERT OR UPDATE OF actions ON automations
  FOR EACH ROW
  EXECUTE FUNCTION automation_check_merchant_category();

-- ---------------------------------------------------------------------------
-- Matching
-- ---------------------------------------------------------------------------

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
    -- A point and a radius: rows without coordinates never match.
    IF cond->>'op' = 'near' THEN
      RETURN t.location_latitude IS NOT NULL AND t.location_longitude IS NOT NULL
        AND automation_distance_m(
          (cond->>'latitude')::double precision,
          (cond->>'longitude')::double precision,
          t.location_latitude::double precision,
          t.location_longitude::double precision
        ) <= (cond->>'radius_m')::double precision;
    END IF;
    RETURN automation_text_matches(
      CASE cond->>'subfield'
        WHEN 'country' THEN t.location_country
        WHEN 'city' THEN t.location_city
        WHEN 'name' THEN t.location_name
      END,
      cond->>'op',
      cond->>'value'
    );
  WHEN 'merchant_category_code' THEN
    -- The effective rubro: a row with neither a source nor an assigned code never matches.
    RETURN automation_list_has(cond->'values', transaction_merchant_category(t));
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
    'country|city|name, op exact|contains, value} or location {op near, '
    'latitude, longitude, radius_m 50..50000, label?} (haversine distance to '
    'the row''s coordinates <= radius_m; no coordinates, no match; label is '
    'display only); merchant_category_code {values text[] of 4-digit MCCs} '
    '(on the effective rubro, transaction_merchant_category; no code, no '
    'match); category {op is_empty | in with values uuid[]}. Text compares '
    'ignore case; unknown fields never match.';

-- ---------------------------------------------------------------------------
-- Applying
-- ---------------------------------------------------------------------------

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
  want_rubro boolean := t.merchant_category_code IS NULL
    AND t.assigned_merchant_category_code IS NULL
    AND NOT t.assigned_merchant_category_is_manual;
  category uuid;
  rubro text;
BEGIN
  IF NOT (want_category OR want_description OR want_note OR want_transfer
          OR want_location OR want_rubro) THEN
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
      OR (want_rubro AND a.actions ? 'set_merchant_category')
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
      t.location_latitude := round((a.actions->'set_location'->>'latitude')::numeric, 6);
      t.location_longitude := round((a.actions->'set_location'->>'longitude')::numeric, 6);
      t.location_automation_id := a.id;
      want_location := false;
    END IF;
    IF want_rubro AND a.actions ? 'set_merchant_category' THEN
      rubro := a.actions->>'set_merchant_category';
      -- An unknown code is skipped, so the assigned-code trigger never fails an insert.
      IF merchant_category_code_is_known(rubro) THEN
        t.assigned_merchant_category_code := rubro;
        t.assigned_merchant_category_automation_id := a.id;
        want_rubro := false;
      END IF;
    END IF;

    EXIT WHEN NOT (want_category OR want_description OR want_note OR want_transfer
                   OR want_location OR want_rubro);
  END LOOP;
  RETURN t;
END;
$$;

COMMENT ON FUNCTION apply_automations(transactions) IS
    'The row with every EMPTY field (category_id when NULL and not manual, '
    'auto_description when NULL, notes when blank and not notes_is_manual, '
    'is_internal_transfer when false and not internal_transfer_is_manual, the '
    'location when it has none and is not location_is_manual, the assigned '
    'rubro when the row has no source or assigned code and it is not '
    'assigned_merchant_category_is_manual) filled by the highest-ranked '
    'matching enabled automation that sets it (priority desc, created_at, id), '
    'with its provenance column. Conditions see the row as passed in. Writes '
    'nothing.';

-- A manual UPDATE of a tracked field drops its provenance (and, for notes, the
-- transfer flag and the assigned rubro, marks it manual so automations leave
-- it alone). A write is automated when it sets the provenance column itself
-- in the same UPDATE, or runs under el_chanchito.applying_automations.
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
  IF NEW.assigned_merchant_category_code IS DISTINCT FROM OLD.assigned_merchant_category_code
     AND NEW.assigned_merchant_category_automation_id
         IS NOT DISTINCT FROM OLD.assigned_merchant_category_automation_id THEN
    NEW.assigned_merchant_category_automation_id := NULL;
    NEW.assigned_merchant_category_is_manual := true;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_transactions_track_manual_edits
  BEFORE UPDATE OF category_id, auto_description, notes, is_internal_transfer,
    location_name, location_city, location_country, location_latitude,
    location_longitude, assigned_merchant_category_code
  ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION automation_track_manual_edits();

-- The row with every automation-owned field reset to empty and its provenance
-- cleared; fields without provenance (manual, scraper-set) are kept. A value
-- the user has since taken over (manual category or location, a transfer
-- link) stays and only loses its provenance. An assigned rubro on a row that
-- now has a source code stays as it is, provenance included: it is inactive,
-- and kept so the panel can still show who assigned it.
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
      t.location_latitude := NULL;
      t.location_longitude := NULL;
    END IF;
    t.location_automation_id := NULL;
  END IF;
  IF t.assigned_merchant_category_automation_id IS NOT NULL
     AND t.merchant_category_code IS NULL THEN
    t.assigned_merchant_category_code := NULL;
    t.assigned_merchant_category_automation_id := NULL;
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
        OR assigned_merchant_category_automation_id IS NOT NULL
        OR (category_id IS NULL AND NOT is_manually_categorized)
        OR auto_description IS NULL
        OR ((notes IS NULL OR btrim(notes) = '') AND NOT notes_is_manual)
        OR (NOT is_internal_transfer AND NOT internal_transfer_is_manual)
        OR (location_name IS NULL AND location_city IS NULL
            AND location_country IS NULL AND location_latitude IS NULL
            AND NOT location_is_manual)
        OR (merchant_category_code IS NULL AND assigned_merchant_category_code IS NULL
            AND NOT assigned_merchant_category_is_manual)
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
        fresh.location_latitude, fresh.location_longitude,
        fresh.location_automation_id,
        fresh.assigned_merchant_category_code,
        fresh.assigned_merchant_category_automation_id)
       IS DISTINCT FROM
       (r.category_id, r.category_automation_id,
        r.auto_description, r.description_automation_id,
        r.notes, r.notes_automation_id,
        r.is_internal_transfer, r.internal_transfer_automation_id,
        r.location_name, r.location_city, r.location_country,
        r.location_latitude, r.location_longitude,
        r.location_automation_id,
        r.assigned_merchant_category_code,
        r.assigned_merchant_category_automation_id) THEN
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
        location_latitude = fresh.location_latitude,
        location_longitude = fresh.location_longitude,
        location_automation_id = fresh.location_automation_id,
        assigned_merchant_category_code = fresh.assigned_merchant_category_code,
        assigned_merchant_category_automation_id = fresh.assigned_merchant_category_automation_id,
        updated_at = now()
      WHERE id = r.id;
      changed := changed + 1;
    END IF;
  END LOOP;
  PERFORM set_config('el_chanchito.applying_automations', COALESCE(previous, ''), true);
  RETURN changed;
END;
$$;

-- The rows an edit or delete of one automation can change: those it owns any
-- field of, plus the non-deleted rows its current definition matches.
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
      OR t.assigned_merchant_category_automation_id = target_id
      OR EXISTS (
        SELECT 1 FROM automations a
        WHERE a.id = target_id AND automation_matches(a, t)
      )
    )
$$;

-- ---------------------------------------------------------------------------
-- Previews
-- ---------------------------------------------------------------------------

-- For each action of a definition, what a recompute would do on the row if it
-- were saved (see V052). set_merchant_category comes last, and adds two
-- reasons: source_code (the row has a source code, so the assigned one is
-- never written or would be inactive) and unknown_merchant_category (the code
-- is no longer known).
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
                             'mark_internal_transfer', 'set_location',
                             'set_merchant_category'] LOOP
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
      same := (fresh.location_name, fresh.location_city, fresh.location_country,
               fresh.location_latitude, fresh.location_longitude)
              IS NOT DISTINCT FROM
              (t.location_name, t.location_city, t.location_country,
               t.location_latitude, t.location_longitude);
      taken_reason := CASE WHEN base.location_is_manual THEN 'manual' ELSE 'not_empty' END;
    WHEN 'set_merchant_category' THEN
      -- A row with a source code is blocked, whoever owns its inactive assigned value.
      winner := CASE WHEN base.merchant_category_code IS NULL
                     THEN fresh.assigned_merchant_category_automation_id END;
      same := fresh.assigned_merchant_category_code
              IS NOT DISTINCT FROM t.assigned_merchant_category_code;
      taken_reason := CASE
        WHEN base.merchant_category_code IS NOT NULL THEN 'source_code'
        WHEN base.assigned_merchant_category_is_manual THEN 'manual'
        WHEN base.assigned_merchant_category_code IS NOT NULL THEN 'not_empty'
        ELSE 'unknown_merchant_category'
      END;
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

-- ---------------------------------------------------------------------------
-- Contract comments
-- ---------------------------------------------------------------------------

COMMENT ON COLUMN automations.actions IS
    'JSON object with any of set_category (uuid), set_description (text), '
    'set_note (text), mark_internal_transfer (true), set_location '
    '({name?, city?, country?, latitude?, longitude?}; coordinates both or '
    'neither; at least one text or the pin), set_merchant_category (a known '
    '4-digit MCC; fills assigned_merchant_category_code on a row without a '
    'source code, V059).';
COMMENT ON TABLE automations IS
    'Rules that fill empty transaction fields (category, auto_description, '
    'notes, is_internal_transfer, location, assigned rubro) on insert and on '
    'recompute. Replaces category_rules and description_aliases (V052).';
