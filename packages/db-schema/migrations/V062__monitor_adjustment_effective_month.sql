-- V062: Optional month for a monitor adjustment ("variación").
--
-- NULL (every existing row) keeps the V040 behavior: it applies from its
-- transaction's date to the end of that month. Otherwise it applies to the
-- given month, stored as its first day, from that day on. Idempotent.

ALTER TABLE monitor_adjustments
  ADD COLUMN IF NOT EXISTS effective_month DATE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'monitor_adjustments_effective_month_first_day'
  ) THEN
    ALTER TABLE monitor_adjustments
      ADD CONSTRAINT monitor_adjustments_effective_month_first_day
      CHECK (EXTRACT(DAY FROM effective_month) = 1);
  END IF;
END $$;
