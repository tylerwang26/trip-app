-- trip-app v0.8 2026-12-15 (Tyler: 行程項目附代表照片、網路連結與旅遊部落客連結)
ALTER TABLE items ADD COLUMN image_url TEXT;     -- external https photo (hotlinked), used when image_id is empty
ALTER TABLE items ADD COLUMN links TEXT;         -- JSON array of {t: title, u: https url, k: 'web'|'blog', by: author/site}
