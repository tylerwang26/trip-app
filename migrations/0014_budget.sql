-- v0.38 2026-12-16: trip budget.  Costs the person gave live in items.cost (used as they are); everything else is an estimate stored here:
-- one line per item without a cost (item_id set) or one line per day and category for the unspecified meals / city transport (item_id NULL).
CREATE TABLE IF NOT EXISTS budget_lines (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  item_id TEXT,
  day TEXT,
  cat TEXT NOT NULL,
  label TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  basis TEXT NOT NULL DEFAULT '',
  src TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'typical',      -- agency | typical | habit | manual
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS budget_trip ON budget_lines(trip_id, day);
