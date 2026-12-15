-- trip-app v0.20 2026-12-15: tax-refund (退稅) estimate lines in the calculator history.
-- Explicit columns (not the extras JSON, which the worker cuts at 600 characters) so the per-person / per-store / per-day running total is reliable.
-- A line only counts toward a shop's minimum when tf_store is not empty; the threshold is per purchaser (created_by) + store + day (tf_day = the date in the destination's time zone).
ALTER TABLE calc_history ADD COLUMN tf_country TEXT NOT NULL DEFAULT '';   -- 'JP' ...; '' = not a tax-refund line
ALTER TABLE calc_history ADD COLUMN tf_store TEXT NOT NULL DEFAULT '';
ALTER TABLE calc_history ADD COLUMN tf_day TEXT NOT NULL DEFAULT '';       -- YYYY-MM-DD in the destination time zone
ALTER TABLE calc_history ADD COLUMN tf_rate REAL;                          -- 0.10 / 0.08 (tax rate that was applied)
ALTER TABLE calc_history ADD COLUMN tf_pretax REAL;                        -- amount before tax, in the local currency
ALTER TABLE calc_history ADD COLUMN tf_tax REAL;                           -- consumption tax inside this line
