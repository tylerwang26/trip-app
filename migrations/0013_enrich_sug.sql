-- v0.26 2026-12-16: auto-enrichment (blogger links + hotel photo after an import) and auto-added checklist suggestions
ALTER TABLE items ADD COLUMN enriched_at INTEGER;                       -- when the web research for this item finished (null = never run)
ALTER TABLE trips ADD COLUMN sug_done TEXT NOT NULL DEFAULT '[]';       -- names of the suggestion groups already added (a deleted suggestion must not come back)
