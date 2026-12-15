-- trip-app v0.10 2026-12-15: more photos per item (JSON array of https urls, shown as a gallery in the picture popup)
ALTER TABLE items ADD COLUMN images TEXT;
