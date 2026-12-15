// trip-app v0.9 2026-12-15 — turn a researched media list into SQL for one trip (no private data in this file).
// usage:  node scripts/apply_media.mjs <trip-id> media.json > media.sql
//         npx wrangler d1 execute trip-app --remote --file media.sql
// media.json = [{ "title": "<exact item title>", "image_url": "https://..." | null, "links": [{ "t": "title", "u": "https://...", "k": "web"|"blog", "by": "site / author (year)" }] }]
// Items that already have an uploaded picture (image_id) keep it; only image_url / links are written.
import { readFileSync } from 'node:fs';
const [tripId, file] = process.argv.slice(2);
if (!/^[0-9a-f]{8,32}$/.test(tripId || '') || !file) { console.error('usage: node scripts/apply_media.mjs <trip-id> media.json'); process.exit(1); }
const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
const ok = (u) => typeof u === 'string' && /^https:\/\/[^\s"'<>]{4,490}$/i.test(u);
for (const m of JSON.parse(readFileSync(file, 'utf8'))) {
  const links = (m.links || []).filter((l) => ok(l.u)).slice(0, 6).map((l) => ({ t: l.t || l.u, u: l.u, k: l.k === 'blog' ? 'blog' : 'web', by: l.by || '' }));
  console.log(`UPDATE items SET image_url=${ok(m.image_url) ? q(m.image_url) : 'NULL'}, links=${links.length ? q(JSON.stringify(links)) : 'NULL'} WHERE trip_id=${q(tripId)} AND title=${q(m.title)} AND image_id IS NULL;`);
}
