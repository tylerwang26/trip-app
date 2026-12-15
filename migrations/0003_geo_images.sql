-- trip-app v0.3 2026-12-15 (Tyler: 每段行程右側縮圖、兩種地圖連結、旅遊迷霧虛線路徑)
ALTER TABLE items ADD COLUMN lat REAL;
ALTER TABLE items ADD COLUMN lon REAL;
ALTER TABLE items ADD COLUMN image_id TEXT;           -- a files.id (an image) shown as the row's thumbnail
ALTER TABLE trips ADD COLUMN route_token TEXT;        -- random token: the read-only route (places + coordinates only) can be fetched without login, for Portal 旅遊迷霧
