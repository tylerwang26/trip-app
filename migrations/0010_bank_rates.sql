-- trip-app v0.17 2026-12-15: bank exchange rates (pushed daily by scripts/fetch_rates.mjs) and each user's chosen banks
CREATE TABLE IF NOT EXISTS bank_rates (
  bank TEXT NOT NULL,
  cur TEXT NOT NULL,                 -- ISO code of the foreign currency
  cash_buy REAL, cash_sell REAL,     -- TWD per 1 unit of cur;  buy = the bank buys the foreign cash from you, sell = you buy it from the bank
  spot_buy REAL, spot_sell REAL,
  app_sell REAL,                     -- online / app preferential selling rate (banks that publish one)
  updated INTEGER NOT NULL,
  PRIMARY KEY (bank, cur)
);
CREATE TABLE IF NOT EXISTS user_banks (
  email TEXT PRIMARY KEY,
  banks TEXT NOT NULL DEFAULT '[]'
);
