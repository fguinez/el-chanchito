-- V055: Merchant category codes and pending authorizations on transactions.
--
-- 1. transactions.merchant_category_code: the ISO 18245 merchant category
--    code (MCC) the card network assigned to the merchant, as four digits
--    ("5812"). NULL when the source reports none (a card authorization not
--    yet settled reports 0, which a scraper sends as no code). Generic: any
--    card source can fill it. A scrape only fills a NULL code; it never
--    replaces one.
--
-- 2. transactions.is_pending: true for an authorization the merchant has not
--    settled yet (retenida / pendiente). The source's latest reading wins on
--    every scrape that reports it, and a row that moves to billed is never
--    pending. A pending authorization that settles under another key is
--    either adopted onto the settled key by the writer (which then clears
--    the flag) or, once no longer listed, soft-deleted by the existing
--    vanished-row cleanup. The cleanup keeps a row the user edited, so an
--    edited authorization that settles under a different amount or date
--    (adoption needs both to match) stays, still pending, next to the
--    settled charge until someone deletes it.
--
-- 3. merchant_category_codes: an MCC -> Spanish label reference for the
--    dashboard. Not a foreign key: a code missing here is still stored and
--    shown as its digits. merchant_category_label() adds the network ranges
--    that are one label each (airlines, car rental, lodging).
--
-- 4. Automations learn a condition {field: "merchant_category_code",
--    values: ["5812", ...]}: matches a row whose code is one of the values;
--    a row with no code never matches. automation_json_is_list gains the
--    'mcc' kind (a string of exactly four digits). Every replaced function
--    keeps its V053 signature and body apart from the new branch.
--
-- No data changes: existing rows get NULL / false and fill on later scrapes.
-- Idempotent.

ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS merchant_category_code text,
    ADD COLUMN IF NOT EXISTS is_pending boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'transactions_merchant_category_code_format'
  ) THEN
    ALTER TABLE transactions
      ADD CONSTRAINT transactions_merchant_category_code_format
      CHECK (merchant_category_code ~ '^[0-9]{4}$');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'transactions_billed_not_pending'
  ) THEN
    ALTER TABLE transactions
      ADD CONSTRAINT transactions_billed_not_pending
      CHECK (NOT (is_pending AND billing_status = 'billed'));
  END IF;
END;
$$;

COMMENT ON COLUMN transactions.merchant_category_code IS
    'ISO 18245 merchant category code (4 digits) as the source reports it; NULL when not reported. Filled by a scrape only while NULL.';
COMMENT ON COLUMN transactions.is_pending IS
    'True for a card authorization not yet settled by the merchant, as the source last reported it. Never true on a billed row.';

CREATE TABLE IF NOT EXISTS merchant_category_codes (
    code text PRIMARY KEY CHECK (code ~ '^[0-9]{4}$'),
    label text NOT NULL CHECK (btrim(label) <> '')
);

COMMENT ON TABLE merchant_category_codes IS
    'ISO 18245 merchant category codes and their Spanish labels, for display. Reference data, not a foreign key.';

INSERT INTO merchant_category_codes (code, label) VALUES
    ('4111', 'Transporte público'),
    ('4121', 'Taxis y transporte por aplicación'),
    ('4131', 'Buses interurbanos'),
    ('4411', 'Cruceros'),
    ('4511', 'Aerolíneas'),
    ('4722', 'Agencias de viaje y turismo'),
    ('4784', 'Peajes y autopistas'),
    ('4789', 'Servicios de transporte'),
    ('4812', 'Equipos de telecomunicaciones'),
    ('4814', 'Servicios de telecomunicaciones'),
    ('4816', 'Servicios de internet e información'),
    ('4899', 'Televisión por cable y streaming'),
    ('4900', 'Servicios básicos'),
    ('5045', 'Computadores y periféricos'),
    ('5200', 'Artículos para el hogar'),
    ('5211', 'Materiales de construcción'),
    ('5251', 'Ferreterías'),
    ('5261', 'Viveros y jardinería'),
    ('5300', 'Clubes de precio mayorista'),
    ('5309', 'Tiendas libres de impuestos'),
    ('5311', 'Tiendas por departamento'),
    ('5331', 'Tiendas de variedades'),
    ('5399', 'Mercadería general'),
    ('5411', 'Supermercados'),
    ('5422', 'Carnicerías y pescaderías'),
    ('5441', 'Confiterías'),
    ('5451', 'Productos lácteos'),
    ('5462', 'Panaderías y pastelerías'),
    ('5499', 'Almacenes y tiendas de alimentos'),
    ('5511', 'Concesionarios de autos'),
    ('5532', 'Neumáticos'),
    ('5533', 'Repuestos de autos'),
    ('5541', 'Estaciones de servicio'),
    ('5542', 'Combustible autoservicio'),
    ('5611', 'Ropa masculina'),
    ('5621', 'Ropa femenina'),
    ('5641', 'Ropa infantil'),
    ('5651', 'Ropa familiar'),
    ('5655', 'Ropa deportiva'),
    ('5661', 'Zapaterías'),
    ('5691', 'Tiendas de ropa'),
    ('5699', 'Ropa y accesorios'),
    ('5712', 'Muebles y decoración'),
    ('5722', 'Electrodomésticos'),
    ('5732', 'Electrónica'),
    ('5734', 'Software'),
    ('5735', 'Tiendas de música'),
    ('5811', 'Banquetería'),
    ('5812', 'Restaurantes'),
    ('5813', 'Bares y discotecas'),
    ('5814', 'Comida rápida'),
    ('5815', 'Libros, películas y música digitales'),
    ('5816', 'Juegos digitales'),
    ('5817', 'Aplicaciones digitales'),
    ('5818', 'Bienes digitales'),
    ('5912', 'Farmacias'),
    ('5921', 'Botillerías'),
    ('5940', 'Bicicletas'),
    ('5941', 'Artículos deportivos'),
    ('5942', 'Librerías'),
    ('5943', 'Papelerías'),
    ('5944', 'Joyerías y relojerías'),
    ('5945', 'Jugueterías'),
    ('5947', 'Regalos y souvenirs'),
    ('5977', 'Cosméticos'),
    ('5992', 'Florerías'),
    ('5995', 'Tiendas de mascotas'),
    ('5999', 'Comercio minorista'),
    ('6010', 'Retiro de efectivo en sucursal'),
    ('6011', 'Retiro de efectivo en cajero'),
    ('6051', 'Casas de cambio'),
    ('6300', 'Seguros'),
    ('6513', 'Arriendos y corretaje de propiedades'),
    ('7011', 'Hoteles y alojamiento'),
    ('7032', 'Campings y centros recreativos'),
    ('7210', 'Lavanderías'),
    ('7230', 'Peluquerías y barberías'),
    ('7298', 'Spas y centros de belleza'),
    ('7372', 'Servicios informáticos'),
    ('7399', 'Servicios empresariales'),
    ('7512', 'Arriendo de autos'),
    ('7523', 'Estacionamientos'),
    ('7538', 'Talleres mecánicos'),
    ('7542', 'Lavado de autos'),
    ('7832', 'Cines'),
    ('7922', 'Teatros y entradas'),
    ('7929', 'Música y entretenimiento en vivo'),
    ('7941', 'Clubes deportivos'),
    ('7991', 'Atracciones turísticas'),
    ('7996', 'Parques de diversiones'),
    ('7997', 'Gimnasios y clubes'),
    ('7999', 'Recreación'),
    ('8011', 'Médicos'),
    ('8021', 'Dentistas'),
    ('8042', 'Optometristas'),
    ('8043', 'Ópticas'),
    ('8062', 'Hospitales y clínicas'),
    ('8071', 'Laboratorios médicos'),
    ('8099', 'Servicios de salud'),
    ('8211', 'Colegios'),
    ('8220', 'Universidades e institutos'),
    ('8299', 'Educación'),
    ('8398', 'Organizaciones benéficas'),
    ('8641', 'Asociaciones'),
    ('8999', 'Servicios profesionales'),
    ('9211', 'Tribunales'),
    ('9222', 'Multas'),
    ('9311', 'Impuestos'),
    ('9399', 'Servicios de gobierno'),
    ('9402', 'Correos')
ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label;

-- The label of a code: its own row, else the network range it falls in,
-- else NULL (the dashboard then shows the digits).
CREATE OR REPLACE FUNCTION merchant_category_label(mcc text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    (SELECT label FROM merchant_category_codes WHERE code = mcc),
    CASE
      WHEN mcc !~ '^[0-9]{4}$' THEN NULL
      WHEN mcc BETWEEN '3000' AND '3350' THEN 'Aerolíneas'
      WHEN mcc BETWEEN '3351' AND '3500' THEN 'Arriendo de autos'
      WHEN mcc BETWEEN '3501' AND '3999' THEN 'Hoteles y alojamiento'
    END
  )
$$;

COMMENT ON FUNCTION merchant_category_label(text) IS
    'Spanish label of an MCC: its merchant_category_codes row, else its network range (3000-3350 airlines, 3351-3500 car rental, 3501-3999 lodging), else NULL.';

-- ---------------------------------------------------------------------------
-- Automations
-- ---------------------------------------------------------------------------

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
      WHEN 'mcc' THEN jsonb_typeof(item) = 'string'
        AND (item #>> '{}') ~ '^[0-9]{4}$'
      ELSE false
    END) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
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
  WHEN 'merchant_category_code' THEN
    RETURN automation_json_is_list(cond->'values', 'mcc');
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
    -- A row whose source reported no code never matches.
    RETURN automation_list_has(cond->'values', t.merchant_category_code);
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
    '(no code, no match); category {op is_empty | in with values uuid[]}. Text '
    'compares ignore case; unknown fields never match.';

