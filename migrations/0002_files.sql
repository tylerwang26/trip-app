-- trip-app v0.2 2026-12-15 (Tyler: 旅行社 PDF、圖片檔要留著讓我看): files live in R2 (binding FILES), this table is the index.
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS files_trip ON files(trip_id, created_at);
