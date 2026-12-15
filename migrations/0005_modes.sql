-- trip-app v0.5 2026-12-15 (Tyler: 交通工具預設 Uber、可改成步行／火車／捷運／船／飛機等)
ALTER TABLE items ADD COLUMN mode TEXT;                 -- chosen transport mode of a flight / transport item (NULL = guess from the title)
CREATE TABLE IF NOT EXISTS leg_modes (                  -- the mode chosen for a suggested connector between two stops (key = from-id>to-id or h:out:0 ...)
  trip_id TEXT NOT NULL, leg_key TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY (trip_id, leg_key)
);
