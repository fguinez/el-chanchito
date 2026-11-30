-- V053: Automations learn coordinates: a "near" location condition and a
-- set_location action that can drop a pin.
--
-- 1. Condition `{field: "location", op: "near", latitude, longitude,
--    radius_m, label?}` matches a transaction whose stored coordinates lie
--    within radius_m metres of the point (great-circle distance by the
--    haversine formula on a spherical Earth, no PostGIS). latitude is a JSON
--    number in -90..90, longitude in -180..180, radius_m an integer in
--    50..50000; label (the picked place's name) is display only and never
--    read by the matching. A transaction without coordinates never matches.
--    The text conditions ({subfield country|city|name, op exact|contains,
--    value}) are unchanged.
--
-- 2. set_location takes optional `latitude` + `longitude` (JSON numbers, both
--    or neither, same ranges) beside name / city / country; at least one of
--    the three texts or the pin is required, so a pin alone is valid.
--    Applying it writes location_latitude / location_longitude (rounded to
--    the columns' 6 decimals) with the texts, under the same
--    location_automation_id; recompute resets and compares the coordinates
--    it owns along with the texts, and previews count a changed pin as a
--    change. The BEFORE UPDATE provenance trigger already watched the
--    coordinates (V052), so it is not replaced.
--
-- Every replaced function keeps its V052 signature; only the location parts
-- of their bodies change. Stored automations stay valid (the new keys are
-- optional), so no data changes. Idempotent.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- A JSON number within -bound..bound degrees.
CREATE OR REPLACE FUNCTION automation_json_is_coordinate(value jsonb, bound numeric)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(jsonb_typeof(value) = 'number'
    AND (value #>> '{}')::numeric BETWEEN -bound AND bound, false)
$$;

COMMENT ON FUNCTION automation_json_is_coordinate(jsonb, numeric) IS
    'True when the JSON value is a number in -bound..bound (90 for a '
    'latitude, 180 for a longitude).';

-- Great-circle distance in metres between two WGS84 points (haversine on a
-- sphere of the mean Earth radius, 6371008.8 m; within ~0.5% of the
-- ellipsoid, plenty for a radius of tens of metres or more).
CREATE OR REPLACE FUNCTION automation_distance_m(
  lat1 double precision,
  lon1 double precision,
  lat2 double precision,
  lon2 double precision
)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT 2 * 6371008.8 * asin(least(1, sqrt(
    sin(radians(lat2 - lat1) / 2) ^ 2
    + cos(radians(lat1)) * cos(radians(lat2)) * sin(radians(lon2 - lon1) / 2) ^ 2
  )))
$$;

COMMENT ON FUNCTION automation_distance_m(double precision, double precision,
                                          double precision, double precision) IS
    'Haversine distance in metres between (lat1, lon1) and (lat2, lon2), in '
    'degrees. NULL when any input is NULL.';

-- ---------------------------------------------------------------------------
-- Definition validation
-- ---------------------------------------------------------------------------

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
    IF (cond->>'op') = 'near' THEN
      -- label is display only: absent, null or a non-blank string.
      RETURN COALESCE(automation_json_is_coordinate(cond->'latitude', 90)
        AND automation_json_is_coordinate(cond->'longitude', 180)
        AND jsonb_typeof(cond->'radius_m') = 'number'
        AND (cond->>'radius_m')::numeric = trunc((cond->>'radius_m')::numeric)
        AND (cond->>'radius_m')::numeric BETWEEN 50 AND 50000
        AND (automation_json_is_optional(cond->'label', 'null')
             OR automation_json_is_text(cond->'label')), false);
    END IF;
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

-- set_location: an object of name / city / country (each a non-blank
-- string) and latitude + longitude (numbers in range, both or neither), at
-- least one text or the pin, no other keys.
CREATE OR REPLACE FUNCTION automation_location_is_valid(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    jsonb_typeof(value) = 'object'
    AND value <> '{}'::jsonb
    AND (value - ARRAY['name', 'city', 'country', 'latitude', 'longitude']) = '{}'::jsonb
    AND (NOT value ? 'name' OR automation_json_is_text(value->'name'))
    AND (NOT value ? 'city' OR automation_json_is_text(value->'city'))
    AND (NOT value ? 'country' OR automation_json_is_text(value->'country'))
    AND (value ? 'latitude') = (value ? 'longitude')
    AND (NOT value ? 'latitude' OR automation_json_is_coordinate(value->'latitude', 90))
    AND (NOT value ? 'longitude' OR automation_json_is_coordinate(value->'longitude', 180)),
    false)
$$;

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
    'display only); category {op is_empty | in with values uuid[]}. Text '
    'compares ignore case; unknown fields never match.';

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
      t.location_latitude := round((a.actions->'set_location'->>'latitude')::numeric, 6);
      t.location_longitude := round((a.actions->'set_location'->>'longitude')::numeric, 6);
      t.location_automation_id := a.id;
      want_location := false;
    END IF;

    EXIT WHEN NOT (want_category OR want_description OR want_note OR want_transfer
                   OR want_location);
  END LOOP;
  RETURN t;
END;
$$;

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
        fresh.location_latitude, fresh.location_longitude,
        fresh.location_automation_id)
       IS DISTINCT FROM
       (r.category_id, r.category_automation_id,
        r.auto_description, r.description_automation_id,
        r.notes, r.notes_automation_id,
        r.is_internal_transfer, r.internal_transfer_automation_id,
        r.location_name, r.location_city, r.location_country,
        r.location_latitude, r.location_longitude,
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
        location_latitude = fresh.location_latitude,
        location_longitude = fresh.location_longitude,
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

-- ---------------------------------------------------------------------------
-- Previews
-- ---------------------------------------------------------------------------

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
      same := (fresh.location_name, fresh.location_city, fresh.location_country,
               fresh.location_latitude, fresh.location_longitude)
              IS NOT DISTINCT FROM
              (t.location_name, t.location_city, t.location_country,
               t.location_latitude, t.location_longitude);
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

-- ---------------------------------------------------------------------------
-- Contract comments
-- ---------------------------------------------------------------------------

COMMENT ON COLUMN automations.actions IS
    'JSON object with any of set_category (uuid), set_description (text), '
    'set_note (text), mark_internal_transfer (true), set_location '
    '({name?, city?, country?, latitude?, longitude?}; coordinates both or '
    'neither; at least one text or the pin).';
COMMENT ON COLUMN automations.conditions IS
    'Non-empty JSON array of {field, op?, value?/values?/...} conditions; see '
    'automation_condition_matches for each field (location also takes '
    '{op near, latitude, longitude, radius_m, label?}, V053).';
COMMENT ON COLUMN transactions.location_automation_id IS
    'Automation that set location_name/city/country/latitude/longitude '
    '(set_location); NULL when unset, scraped or set by hand. No FK.';
