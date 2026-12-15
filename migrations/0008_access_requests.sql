-- trip-app v0.13 2026-12-15 (Tyler: 新的登入申請要通知我，我在後台審核)
CREATE TABLE IF NOT EXISTS access_requests (
  email TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending / approved / denied
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  notified_at INTEGER NOT NULL DEFAULT 0
);
