-- trip-app v0.1 2026-12-15 (Tyler: 移植旅遊管理 app，家人用 email 登入與編輯)
-- Login = e-mail code (Resend) -> session cookie, same pattern as CoDeck.  Access to a trip = a row in trip_members.
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, ua TEXT);
CREATE TABLE IF NOT EXISTS login_codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS auth_rate (k TEXT NOT NULL, slot TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (k, slot));

CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dest TEXT NOT NULL DEFAULT '',
  start_date TEXT,              -- YYYY-MM-DD
  end_date TEXT,
  currency TEXT NOT NULL DEFAULT 'TWD',   -- the home currency totals are shown in
  fx TEXT NOT NULL DEFAULT '{}',          -- {"JPY":0.21} = 1 JPY in home currency
  travelers INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trip_members (
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')),
  added_at INTEGER NOT NULL,
  PRIMARY KEY (trip_id, email)
);
CREATE INDEX IF NOT EXISTS trip_members_email ON trip_members(email);

-- one table for everything that has a place in the trip; kind picks the tab it shows in
--   flight | hotel | transport | doc (entry documents, tickets, insurance) | spot | meal | event | todo
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  date TEXT,                    -- YYYY-MM-DD (hotel: check-in)
  time TEXT,                    -- HH:MM
  end_date TEXT,                -- hotel: check-out
  end_time TEXT,
  title TEXT NOT NULL,
  place TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL DEFAULT '',          -- booking / confirmation number, flight no.
  status TEXT NOT NULL DEFAULT '',       -- '' | todo | booked | done
  note TEXT NOT NULL DEFAULT '',
  cost REAL,
  currency TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS items_trip ON items(trip_id, kind, date, time);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  date TEXT,
  category TEXT NOT NULL DEFAULT '其他',
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  paid_by TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS expenses_trip ON expenses(trip_id, date);
