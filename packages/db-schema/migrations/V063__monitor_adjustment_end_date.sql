-- V063: Optional end date for a monitor adjustment ("variación"), replacing
-- the optional month of V062.
--
-- A variación applies from its transaction's date to end_date, inclusive;
-- NULL keeps the default, the end of the transaction's month. A row with a
-- later month now ends on that month's last day (and applies from its
-- transaction on, not from day 1); one with an earlier month, which no range
-- can express, goes back to the default. Idempotent.

ALTER TABLE monitor_adjustments
  ADD COLUMN IF NOT EXISTS end_date DATE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'monitor_adjustments'
      AND column_name = 'effective_month'
  ) THEN
    UPDATE monitor_adjustments a
    SET end_date = (a.effective_month + INTERVAL '1 month - 1 day')::date
    FROM transactions t
    WHERE t.id = a.transaction_id
      AND a.effective_month > t.transaction_date;
  END IF;
END $$;

-- Takes monitor_adjustments_effective_month_first_day with it.
ALTER TABLE monitor_adjustments
  DROP COLUMN IF EXISTS effective_month;
