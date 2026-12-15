-- trip-app v0.19 2026-12-15: travel calculator history (per trip, visible to members) and a receipt photo linked to an expense
CREATE TABLE IF NOT EXISTS calc_history (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',     -- what I am buying
  expr TEXT NOT NULL DEFAULT '',      -- what was typed, e.g. 1280*3
  amount REAL NOT NULL,               -- the foreign amount that was converted (after discount / tax)
  currency TEXT NOT NULL,             -- ISO code of that amount
  twd REAL,                           -- converted into the trip's home currency (column name is historical)
  rate REAL,                          -- home currency per 1 unit of currency that was used
  bank TEXT NOT NULL DEFAULT '',      -- bank id, or '' for the trip's own fx
  rate_type TEXT NOT NULL DEFAULT '', -- cash_sell / spot_sell / cash_buy / trip
  extras TEXT NOT NULL DEFAULT '{}'   -- JSON: tax, discount, split, fee, total incl. fee
);
CREATE INDEX IF NOT EXISTS calc_history_trip ON calc_history(trip_id, created_at DESC);
-- a kept receipt photo is a row in files; the expense points at it
ALTER TABLE expenses ADD COLUMN file_id TEXT;
