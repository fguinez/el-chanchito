-- V059: Rubro conditions accept whole groups.
--
-- The automation condition {field: "merchant_category_code", values: [...]}
-- (V055) now takes, mixed in `values`, 4-digit codes and group tokens
-- "group:<slug>" naming a merchant_category_groups row (V058), for example
-- ["group:restaurantes", "5999"].
--
-- 1. The group is stored, never its expansion: a code a later migration adds
--    to a group is covered by every automation that selected the group, on
--    rows inserted or recomputed after it (stored rows are not re-evaluated).
--
-- 2. Matching: a row matches when its code is listed or
--    "group:" || merchant_category_group(code) is. A row without a code never
--    matches. Reads the scraped transactions.merchant_category_code.
--
-- 3. Validation: the CHECK (automation_json_is_list, kind 'mcc') accepts a
--    4-digit code or a well-formed group token and stays IMMUTABLE. Whether
--    the group exists is a table read, so it lives in a trigger on
--    automations instead of the CHECK: pg_dump restores CHECKs before
--    loading data (automations sorts before merchant_category_groups) but
--    creates triggers after, so a backup with group tokens still restores.
--    The trigger only runs when conditions are written.
--
-- Code-only automations keep their meaning; no data changes. Idempotent.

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
      -- A code, or a rubro group token (existence: automation_check_rubro_groups).
      WHEN 'mcc' THEN jsonb_typeof(item) = 'string'
        AND (item #>> '{}') ~ '^([0-9]{4}|group:[a-z0-9]+(-[a-z0-9]+)*)$'
      ELSE false
    END) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

-- Refuse a rubro condition naming a group that does not exist; matching
-- would just skip it, so a typo would save an automation that never fires.
CREATE OR REPLACE FUNCTION automation_check_rubro_groups()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  unknown text;
BEGIN
  SELECT v.token INTO unknown
  FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(NEW.conditions) = 'array' THEN NEW.conditions ELSE '[]' END
       ) AS c(cond)
  CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(c.cond->'values') = 'array' THEN c.cond->'values' ELSE '[]' END
       ) AS v(token)
  WHERE c.cond->>'field' = 'merchant_category_code'
    -- Malformed tokens are left to the CHECK, which names its constraint.
    AND v.token ~ '^group:[a-z0-9]+(-[a-z0-9]+)*$'
    AND NOT EXISTS (
      SELECT 1 FROM merchant_category_groups g WHERE g.slug = substr(v.token, 7)
    )
  LIMIT 1;
  IF unknown IS NOT NULL THEN
    RAISE EXCEPTION 'unknown merchant category group in automation conditions: %', unknown
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_automations_rubro_groups ON automations;
CREATE TRIGGER trg_automations_rubro_groups
  BEFORE INSERT OR UPDATE OF conditions ON automations
  FOR EACH ROW EXECUTE FUNCTION automation_check_rubro_groups();

COMMENT ON FUNCTION automation_check_rubro_groups() IS
    'Trigger on automations: refuses (check_violation) a merchant_category_code '
    'condition whose "group:<slug>" token names no merchant_category_groups row.';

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
    -- The code itself or its rubro group; a row whose source reported no
    -- code never matches.
    RETURN t.merchant_category_code IS NOT NULL
      AND (automation_list_has(cond->'values', t.merchant_category_code)
           OR automation_list_has(cond->'values',
                'group:' || merchant_category_group(t.merchant_category_code)));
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
    'display only); merchant_category_code {values text[] of 4-digit MCCs '
    'and "group:<slug>" rubro group tokens} (the code or its '
    'merchant_category_group() is listed; no code, no match); category {op is_empty | in with values uuid[]}. Text '
    'compares ignore case; unknown fields never match.';

