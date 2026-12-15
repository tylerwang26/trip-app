-- trip-app v0.4 2026-12-15 (Tyler: 每個 user 可以設置各自 home 的位置；行程匯入時補上家↔出發點的交通)
CREATE TABLE IF NOT EXISTS user_home (
  email TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
