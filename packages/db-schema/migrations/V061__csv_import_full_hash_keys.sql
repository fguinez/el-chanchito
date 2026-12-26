-- V061: Re-key the CSV-imported transactions with the full-hash external_id.
--
-- The CSV import cut its key, base64url('date|description|amount'), to 24
-- characters: 18 bytes, so the date and the first 7 bytes of the description.
-- Same-day rows whose descriptions start alike shared a key and only the first
-- was stored. The import now uses
--   csv_{sha256 hex of 'date|description|amount'}_{n}
-- where n counts the identical rows before it in the file
-- (apps/web/src/lib/csv-import-key.ts). Without this re-key, importing an old
-- file again would add a second copy of every row it had stored. Soft-deleted
-- rows are re-keyed too, so they stay deleted.
--
-- The key must come from the values in the file, not from later edits:
--   * date: read back from the old key, which always holds it whole, so a row
--     whose date was edited still gets its original key. The first imports sent
--     YYYY/MM/DD dates as written and the importer now sends YYYY-MM-DD, hence
--     the replace(). Dates they sent with a time or without padding are not
--     recognized, and those rows keep their old key;
--   * description: the stored one, which edits have left alone since V034. The
--     old parser kept the doubled quotes of an escaped quote and the new one
--     does not, hence the replace(). A description the old parser cut at a
--     separator inside quotes was never stored whole, so it keeps the cut
--     text's key and importing its file again adds the whole one;
--   * amount: only the current one is known. When the old key shows that it
--     changed (a short description leaves room for part of the amount), the row
--     keeps its old key. Otherwise the row gets the key of its current amount,
--     and importing its file again adds the original row back.
--
-- Rows lost to the old key are not recovered here: import their files again.
-- Nothing is deleted. Safe on a fresh database, and idempotent: a new-style key
-- is longer than the pattern matches.

WITH old_keys AS (
    SELECT id, product_id, description, external_id, created_at,
           trim_scale(amount)::text AS amount,
           -- 16 base64 characters are 12 bytes; the date is the first 10.
           encode(substring(
               decode(translate(substr(external_id, 5, 16), '-_', '+/'), 'base64')
               FROM 1 FOR 10
           ), 'escape') AS original_date
    FROM transactions
    WHERE source = 'csv_import'
      AND external_id ~ '^csv_[A-Za-z0-9_-]{16,24}$'
),
new_keys AS (
    SELECT id, product_id,
           'csv_' || encode(sha256(convert_to(content, 'UTF8')), 'hex') || '_'
               || row_number() OVER (
                      PARTITION BY product_id, content ORDER BY created_at, id
                  ) - 1 AS external_id
    FROM (
        SELECT *,
               replace(original_date, '/', '-') || '|' || replace(description, '""', '"')
                   || '|' || amount AS content
        FROM old_keys
        -- Only rows whose old key their content still produces.
        WHERE external_id = 'csv_' || left(
            translate(
                encode(convert_to(
                    original_date || '|' || description || '|' || amount, 'UTF8'
                ), 'base64'),
                E'+/=\n', '-_'
            ), 24)
    ) verified
)
UPDATE transactions t
SET external_id = n.external_id
FROM new_keys n
WHERE t.id = n.id
  -- Already imported again under the new key, before this migration ran.
  AND NOT EXISTS (
      SELECT 1 FROM transactions other
      WHERE other.product_id = n.product_id
        AND other.external_id = n.external_id
  );
