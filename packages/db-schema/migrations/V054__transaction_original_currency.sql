-- V054: The merchant's own currency and amount of a foreign card purchase.
--
-- A purchase made abroad is stored in the currency it was billed in
-- (`amount`, in the product's currency). original_amount / original_currency
-- keep what the merchant charged: MXN 1.000,00 billed as USD 50,50, say.
--
-- * original_currency is an ISO 4217 alphabetic code (three uppercase
--   letters); scrapers that receive the numeric code map it first.
-- * original_amount is signed like `amount` (negative for spending).
-- * Both are NULL together or set together: a currency without a figure (or
--   the reverse) is never stored.
--
-- Generic: any scraper may fill them. A later scrape of the same movement may
-- fill or correct the pair; one that reports no pair leaves it as it is (see
-- apps/scrapers/db/writer.py). Nullable, no backfill. Idempotent.

ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS original_amount NUMERIC(18, 2),
    ADD COLUMN IF NOT EXISTS original_currency TEXT;

ALTER TABLE transactions
    DROP CONSTRAINT IF EXISTS transactions_original_currency_iso;
ALTER TABLE transactions
    ADD CONSTRAINT transactions_original_currency_iso
    CHECK (original_currency IS NULL OR original_currency ~ '^[A-Z]{3}$');

ALTER TABLE transactions
    DROP CONSTRAINT IF EXISTS transactions_original_pair;
ALTER TABLE transactions
    ADD CONSTRAINT transactions_original_pair
    CHECK ((original_amount IS NULL) = (original_currency IS NULL));
