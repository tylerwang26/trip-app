// Make SQL that loads a trip package (seed/*.json) for one owner.  Usage: node scripts/seed_sql.mjs seed/x.json owner@example.com [member@example.com:editor ...] > out.sql
// Same shape the app imports (trip / items / expenses).  Ids are fixed from the file name so re-running replaces instead of duplicating.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const [file, owner, ...members] = process.argv.slice(2);
if (!file || !owner) { console.error('usage: node scripts/seed_sql.mjs <package.json> <owner email> [email:role ...]'); process.exit(1); }
const pkg = JSON.parse(readFileSync(file, 'utf8'));
const q = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
const id = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const tid = id('trip:' + file), now = Date.now(), t = pkg.trip, out = [];
out.push(`DELETE FROM items WHERE trip_id = ${q(tid)}; DELETE FROM expenses WHERE trip_id = ${q(tid)}; DELETE FROM trip_members WHERE trip_id = ${q(tid)}; DELETE FROM trips WHERE id = ${q(tid)};`);
out.push(`INSERT INTO trips (id, name, dest, start_date, end_date, currency, fx, travelers, note, created_by, created_at) VALUES (${[tid, t.name, t.dest || '', t.start_date, t.end_date, t.currency || 'TWD', JSON.stringify(t.fx || {}), t.travelers || 1, t.note || '', owner.toLowerCase()].map(q).join(', ')}, ${now});`);
out.push(`INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (${q(tid)}, ${q(owner.toLowerCase())}, 'owner', ${now});`);
for (const m of members) { const [e, r] = m.split(':'); out.push(`INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (${q(tid)}, ${q(e.toLowerCase())}, ${q(r === 'viewer' ? 'viewer' : 'editor')}, ${now});`); }
pkg.items.forEach((it, i) => {
  out.push(`INSERT INTO items (id, trip_id, kind, date, time, end_date, end_time, title, place, address, phone, url, ref, status, note, cost, currency, lat, lon, updated_by, updated_at) VALUES (${[id(tid + ':i:' + i), tid, it.kind || 'event', it.date, it.time, it.end_date, it.end_time, it.title, it.place || '', it.address || '', it.phone || '', it.url || '', it.ref || '', it.status || '', it.note || '', it.cost ?? null, (it.currency || '').toUpperCase(), it.lat ?? null, it.lon ?? null, 'seed'].map(q).join(', ')}, ${now});`);
});
(pkg.expenses || []).forEach((e, i) => {
  out.push(`INSERT INTO expenses (id, trip_id, date, category, title, amount, currency, paid_by, note, updated_by, updated_at) VALUES (${[id(tid + ':e:' + i), tid, e.date, e.category || '其他', e.title, e.amount, e.currency, e.paid_by || '', e.note || '', 'seed'].map(q).join(', ')}, ${now});`);
});
console.log(out.join('\n'));
