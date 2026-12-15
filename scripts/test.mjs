// Unit tests for src/ask.js (node scripts/test.mjs).  No network: the model and Overpass are injected.
import assert from 'node:assert/strict';
import { parseDateRaw, normalizeRow, normalizeRows, geocodeRows, runExtract } from '../src/extract.js';
import { autoProposals, geocodeProposal, nominatimUrl, nominatimToElements, buildQuery, parsePlaces, makeProposal, runAsk, distM, MAX_PROPOSALS } from '../src/ask.js';

let n = 0; const t = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log('ok  ' + name); }, (e) => { console.log('FAIL ' + name); throw e; });

const trip = { name: 'Nagoya', dest: '名古屋', start_date: '2027-01-02', end_date: '2027-01-08' };
const items = [{ id: 'a1', kind: 'hotel', date: '2027-01-03', time: null, title: 'Hotel', lat: 35.17, lon: 136.88 }];
const OP = { elements: [
  { type: 'node', id: 1, lat: 35.1705, lon: 136.8805, tags: { name: 'ファミリーマート 名駅店', brand: 'ファミリーマート', opening_hours: '24/7' } },
  { type: 'way', id: 2, center: { lat: 35.1712, lon: 136.8812 }, tags: { name: 'セブン-イレブン 名駅', 'addr:city': '名古屋市' } },
  { type: 'node', id: 3, lat: 35.1705, lon: 136.8805, tags: { name: 'ファミリーマート 名駅店' } },   // duplicate of 1
  { type: 'node', id: 4, lat: 35.2, lon: 136.9, tags: {} },                                     // no name
  { type: 'node', id: 5, lat: 99, lon: 136.9, tags: { name: 'bad' } },
] };

await t('buildQuery clamps radius, uses brand regex, escapes free text', () => {
  const b = buildQuery({ lat: 35.17, lon: 136.88, radius_m: 99999, category: 'convenience', brand: 'lawson' });
  assert.equal(b.radius_m, 2000); assert.match(b.q, /around:2000,35\.17000,136\.88000/); assert.match(b.q, /ローソン/); assert.match(b.q, /\[out:json\]\[timeout:12\]/);
  const f = buildQuery({ lat: 1, lon: 2, category: 'nope', query: 'x"];out;//' });
  assert.equal(f.category, 'convenience'); assert.ok(!f.q.includes('x"'), 'special chars stripped'); assert.match(f.q, /"name"~"xout",i/);
  assert.throws(() => buildQuery({ lat: 'a', lon: 2 })); assert.throws(() => buildQuery({ lat: 91, lon: 2 }));
});
await t('nominatim fallback converts results into the same place format', () => {
  const u = nominatimUrl(buildQuery({ lat: 35.17, lon: 136.88, category: 'convenience', brand: 'lawson' }));
  assert.match(u, /bounded=1/); assert.match(u, /q=Lawson/);
  const els = nominatimToElements([{ osm_type: 'node', osm_id: 7, lat: '35.171', lon: '136.881', display_name: 'a, b, c', namedetails: { name: 'ローソン' }, extratags: { branch: '栄店', opening_hours: '24/7' } }, { osm_type: 'bogus', osm_id: 1 }]);
  const p = parsePlaces({ elements: els }, 35.17, 136.88); assert.equal(p.length, 1); assert.equal(p[0].name, 'ローソン 栄店'); assert.equal(p[0].ref, 'node/7'); assert.equal(p[0].opening_hours, '24/7');
});
await t('parsePlaces sorts, dedupes, drops nameless / invalid', () => {
  const p = parsePlaces(OP, 35.17, 136.88);
  assert.equal(p.length, 2); assert.equal(p[0].ref, 'node/1'); assert.ok(p[0].dist_m < p[1].dist_m); assert.equal(p[0].opening_hours, '24/7'); assert.match(p[0].url, /openstreetmap\.org\/node\/1$/);
  assert.equal(distM(0, 0, 0, 0), 0);
});
await t('makeProposal only accepts refs that places_near returned, and takes coordinates from OSM', () => {
  const st = { seen: new Map(), proposals: [], trip, items };
  assert.ok(makeProposal({ osm_ref: 'node/1', why: 'x' }, st).error);
  for (const p of parsePlaces(OP, 35.17, 136.88)) st.seen.set(p.ref, p);
  const r = makeProposal({ osm_ref: 'node/1', title: 'INVENTED', lat: 1, lon: 1, kind: 'weird', date: '2030-01-01', time: '25:00', anchor_item_id: 'a1', why: 'near hotel', source_urls: ['javascript:alert(1)', 'https://example.com/a'] }, st);
  assert.ok(r.ok); const p = st.proposals[0];
  assert.equal(p.title, 'ファミリーマート 名駅店'); assert.equal(p.lat, 35.1705); assert.equal(p.kind, 'spot'); assert.equal(p.date, '2027-01-03'); assert.equal(p.time, null);
  assert.deepEqual(p.web_sources, ['https://example.com/a']); assert.equal(p.stock_verified, false); assert.equal(p.anchor.id, 'a1');
  assert.ok(makeProposal({ osm_ref: 'node/1', why: 'again' }, st).error);
});
await t('makeProposal caps the number of proposals', () => {
  const st = { seen: new Map(), proposals: [], trip, items };
  for (let i = 0; i < 8; i++) st.seen.set('node/' + i, { ref: 'node/' + i, name: 's' + i, lat: 35, lon: 136, dist_m: i, url: 'u' });
  for (let i = 0; i < 8; i++) makeProposal({ osm_ref: 'node/' + i, why: 'w' }, st);
  assert.equal(st.proposals.length, MAX_PROPOSALS);
});

// a scripted "model": get_itinerary -> places_near -> propose_item -> final text
const fc = (name, args, id) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const msg = (text) => ({ type: 'message', content: [{ type: 'output_text', text, annotations: [{ type: 'url_citation', url: 'https://example.com/n?utm_source=x', title: 'src' }] }] });
await t('runAsk loop: tools run, proposal validated, answer + sources returned', async () => {
  const script = [[fc('get_itinerary', {}, 'c1')], [fc('places_near', { lat: 35.17, lon: 136.88, category: 'convenience', center_label: '飯店' }, 'c2')],
    [fc('propose_item', { osm_ref: 'node/1', why: '最近', anchor_item_id: 'a1' }, 'c3'), fc('propose_item', { osm_ref: 'node/999', why: 'invented' }, 'c4')], [msg('FamilyMart 在 70 m，要到店確認有沒有。')]];
  let k = 0; const bodies = [];
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { callModel: async (b) => { bodies.push(b); return { output: script[k++], model: 'mock' }; }, overpass: async () => OP });
  assert.equal(r.proposals.length, 1); assert.equal(r.proposals[0].ref, 'node/1'); assert.match(r.answer, /FamilyMart/); assert.equal(r.sources[0].url, 'https://example.com/n'); assert.equal(r.used.places, 1);
  const outs = bodies[3].input.filter((x) => x.type === 'function_call_output').map((x) => JSON.parse(x.output));
  assert.ok(outs.some((o) => o.error && /osm_ref/.test(o.error)), 'invented ref must be rejected');
  assert.equal(bodies[0].store, false);
});
await t('runAsk caps network tool calls and rounds', async () => {
  let calls = 0;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { noWeb: true, overpass: async () => OP,
    callModel: async (b) => { calls++; return b.tool_choice === 'none' ? { output: [msg('done')] } : { output: [fc('places_near', { lat: 35.17, lon: 136.88, category: 'convenience' }, 'x' + calls)] }; } });
  assert.ok(calls <= 8); assert.ok(r.used.places <= 6); assert.equal(r.answer, 'done');
});
await t('runAsk: request_location ends the round with need_location', async () => {
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: '最近', history: [] }, { callModel: async () => ({ output: [fc('request_location', {}, 'l1')] }) });
  assert.equal(r.need_location, true); assert.ok(r.answer);
});
await t('runAsk: Overpass failure is reported to the model as data, not thrown', async () => {
  let second;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { overpass: async () => { throw new Error('overpass: down'); },
    callModel: async (b) => { if (b.tools.length === 1) return { output: [] }; if (!b.input.some((x) => x.type === 'function_call_output')) return { output: [fc('places_near', { lat: 35, lon: 136, category: 'cafe' }, 'p')] }; second = b.input.at(-1).output; return { output: [msg('暫時查不到')] }; } });
  assert.match(second, /暫時失敗/); assert.equal(r.answer, '暫時查不到');
});
await t('runAsk: out of time -> partial answer with what was found, not an exception', async () => {
  let k = 0;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { budgetMs: 3100, overpass: async () => OP,
    callModel: async () => { k++; if (k === 1) return { output: [fc('places_near', { lat: 35.17, lon: 136.88, category: 'convenience' }, 'a')] }; await new Promise((res) => setTimeout(res, 200)); return { output: [fc('propose_item', { osm_ref: 'node/1', why: 'w' }, 'b')] }; } });
  assert.equal(r.partial, true); assert.match(r.answer, /時間不夠/);
});
await t('runAsk: status callback and parallel places_near in one round', async () => {
  const seen = []; let k = 0;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { onStatus: (x) => seen.push(x), overpass: async () => OP,
    callModel: async () => (++k === 1 ? { output: [fc('places_near', { lat: 35.17, lon: 136.88, category: 'convenience' }, 'a'), fc('places_near', { lat: 35.17, lon: 136.88, category: 'cafe' }, 'b')] } : { output: [msg('ok')] }) });
  assert.equal(r.used.places, 2); assert.ok(seen.some((x) => /查地圖/.test(x))); assert.equal(r.answer, 'ok');
});
await t('autoProposals: names / chain aliases in the answer become proposals (nearest per chain, only real results)', () => {
  const st = { seen: new Map(), proposals: [], trip, items };
  for (const p of parsePlaces(OP, 35.17, 136.88)) st.seen.set(p.ref, p);
  const r = autoProposals('附近有 FamilyMart 和 7-Eleven，也有一間不存在的店 Foo Mart。', st);
  assert.equal(r.length, 2); assert.deepEqual(st.proposals.map((p) => p.ref).sort(), ['node/1', 'way/2']); assert.ok(st.proposals.every((p) => p.auto));
  const st2 = { seen: st.seen, proposals: [], trip, items }; assert.equal(autoProposals('完全沒提到任何店', st2).length, 0);
});
await t('geocodeProposal: web-only shop is proposed only when the map has it, flagged unconfirmed; nothing invented', async () => {
  const st = { seen: new Map(), proposals: [], trip, items, loc: null };
  const none = await geocodeProposal({ place_name: 'Ghost Shop', why: 'w' }, st, { geocode: async () => [] });
  assert.ok(none.error); assert.equal(st.proposals.length, 0);
  const ok = await geocodeProposal({ place_name: 'お土産処 ひだ小路', why: 'web says tax free', source_urls: ['https://example.com/x'] }, st, { geocode: async () => [{ osm_type: 'node', osm_id: 9, lat: '35.171', lon: '136.881', display_name: 'a, b, c, d', namedetails: { name: 'ひだ小路' }, extratags: {} }] });
  assert.ok(ok.ok); assert.equal(st.proposals[0].loc_unconfirmed, true); assert.equal(st.proposals[0].ref, 'node/9'); assert.deepEqual(st.proposals[0].web_sources, ['https://example.com/x']);
});
await t('runAsk: answer names an OSM place but the model never proposed -> auto card; no proposals at all -> nudge round', async () => {
  let k = 0;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { overpass: async () => OP,
    callModel: async () => (++k === 1 ? { output: [fc('places_near', { lat: 35.17, lon: 136.88, category: 'convenience', center_label: 'h' }, 'a')] } : { output: [msg('最近的是 ファミリーマート 名駅店，約 70 m。')] }) });
  assert.equal(r.proposals.length, 1); assert.equal(r.proposals[0].ref, 'node/1');
  let n = 0; const seenTools = [];
  const r2 = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { overpass: async () => OP, geocode: async () => [{ osm_type: 'node', osm_id: 5, lat: '35.171', lon: '136.881', display_name: 'x, y, z, w', namedetails: { name: '鰻の店' }, extratags: {} }],
    callModel: async (b) => { n++; seenTools.push(b.tools.map((x) => x.name).join()); if (n === 1) return { output: [fc('places_near', { lat: 35.17, lon: 136.88, category: 'restaurant' }, 'a')] }; if (n === 2) return { output: [msg('網路上說「鰻の店」很有名。')] }; return { output: [fc('propose_item', { place_name: '鰻の店', why: 'web' }, 'z')] }; } });
  assert.equal(r2.proposals.length, 1); assert.equal(r2.proposals[0].loc_unconfirmed, true); assert.equal(seenTools[2], 'propose_item');
});

// ---- v0.22 import ----
const trip2 = { name: 'Nagoya', dest: '名古屋', start_date: '2027-01-14', end_date: '2027-01-19' };
await t('parseDateRaw: 令和 / 平成 / 民國 / western / full-width digits', () => {
  assert.deepEqual(parseDateRaw('令和9年1月14日(木)', trip2), { date: '2027-01-14', flag: null, era: true });
  assert.equal(parseDateRaw('令和元年5月1日', trip2).date, '2019-05-01'); assert.equal(parseDateRaw('平成30年12月3日', trip2).date, '2018-12-03');
  assert.equal(parseDateRaw('民國116年1月14日', trip2).date, '2027-01-14'); assert.equal(parseDateRaw('2027/01/15', trip2).date, '2027-01-15');
  assert.equal(parseDateRaw('２０２７年１月１６日', trip2).date, '2027-01-16'); assert.equal(parseDateRaw('2027-02-30', trip2).date, null);
});
await t('parseDateRaw: year-less date is inferred only when exactly one year fits the trip; otherwise empty + flag', () => {
  assert.deepEqual(parseDateRaw('1月15日(金)', trip2), { date: '2027-01-15', flag: 'year_inferred' });
  assert.deepEqual(parseDateRaw('1/16', trip2), { date: '2027-01-16', flag: 'year_inferred' });
  assert.equal(parseDateRaw('3月5日', trip2).date, null); assert.equal(parseDateRaw('3月5日', trip2).flag, 'year_missing');
  assert.equal(parseDateRaw('27/1/14', trip2).flag, 'year_unclear'); assert.equal(parseDateRaw('', trip2).date, null);
  const wrap = { start_date: '2026-12-30', end_date: '2027-01-03' }; assert.equal(parseDateRaw('1月2日', wrap).date, '2027-01-02'); assert.equal(parseDateRaw('12月31日', wrap).date, '2026-12-31');
});
await t('parseDateRaw: English month names (year-less ones follow the trip rule)', () => {
  assert.equal(parseDateRaw('Date/time: Jan 15 (Fri) 18:30', trip2).date, '2027-01-15'); assert.equal(parseDateRaw('15 January 2027', trip2).date, '2027-01-15');
  assert.equal(parseDateRaw('March 5, 2027', trip2).date, '2027-03-05'); assert.equal(parseDateRaw('Mar 5', trip2).date, null); assert.equal(parseDateRaw('Jan 15th', trip2).date, '2027-01-15');
});
await t('normalizeRow: era text beats a wrong model ISO date; never guesses; flags outside-trip; maps kinds', () => {
  const a = normalizeRow({ kind: 'hotel', title: 'Hotel X', date_raw: '令和9年1月14日', date: '2019-01-14', end_date_raw: '令和9年1月16日' }, trip2);
  assert.equal(a.date, '2027-01-14'); assert.ok(a.flags.includes('date_corrected')); assert.equal(a.end_date, '2027-01-16'); assert.equal(a.kind, 'hotel');
  const b = normalizeRow({ kind: 'restaurant', title: 'Unagi', date_raw: '1月15日', date: '2025-01-15', time: '18:30' }, trip2);
  assert.equal(b.date, '2027-01-15'); assert.equal(b.kind, 'meal'); assert.equal(b.time, '18:30');
  const c = normalizeRow({ kind: 'sight', title: 'Castle', date_raw: '3月5日', date: '2027-03-05' }, trip2);
  assert.equal(c.date, null); assert.ok(c.flags.includes('year_missing')); assert.equal(c.kind, 'spot');
  const d = normalizeRow({ title: 'Far', date_raw: '2030年1月1日' }, trip2); assert.ok(d.flags.includes('outside_trip'));
  assert.equal(normalizeRow({ title: '' }, trip2), null); assert.equal(normalizeRow({ title: 'x', time: '25:99' }, trip2).time, null);
  assert.equal(normalizeRow({ title: 'x', kind: 'weird' }, trip2).kind, 'event');
  assert.equal(normalizeRows({ items: Array.from({ length: 40 }, (_, i) => ({ title: 't' + i })) }, trip2).length, 20);
});
await t('geocodeRows: coordinates only on a real match; others flagged geo_pending; flights skipped', async () => {
  const rows = [normalizeRow({ kind: 'hotel', title: 'Hotel A', address: 'Nagoya 1-1', date_raw: '2027/1/14' }, trip2), normalizeRow({ kind: 'sight', title: 'Nowhere Shrine', date_raw: '2027/1/15' }, trip2), normalizeRow({ kind: 'flight', title: 'XX1 TPE→NGO' }, trip2)];
  const items = [{ id: 'a', kind: 'hotel', date: '2027-01-14', lat: 35.17, lon: 136.88 }];
  await geocodeRows(rows, items, { geocode: async (b) => (b.text.includes('Nagoya') ? [{ osm_type: 'node', osm_id: 3, lat: '35.171', lon: '136.881', display_name: 'a, b, c, d', namedetails: { name: 'Hotel A' }, extratags: {} }] : []) });
  assert.equal(rows[0].lat, 35.171); assert.ok(rows[0].flags.includes('geo_found')); assert.equal(rows[1].lat, null); assert.ok(rows[1].flags.includes('geo_pending')); assert.ok(!rows[2].flags.includes('geo_pending'));
});
await t('runExtract: model JSON -> validated rows; bad JSON retried once; not-travel reported', async () => {
  let k = 0;
  const good = JSON.stringify({ items: [{ kind: 'hotel', title: 'Hotel A', date_raw: '令和9年1月14日', place: 'Hotel A', ref: 'ABC123' }] });
  const r = await runExtract({}, { trip: trip2, items: [], today: '2026-12-15', name: 'x.pdf', text: 'abc', images: [] }, { callModel: async () => ({ text: ++k === 1 ? 'nope' : good, provider: 'mock' }), geocode: async () => [] });
  assert.equal(k, 2); assert.equal(r.rows[0].date, '2027-01-14'); assert.equal(r.rows[0].ref, 'ABC123');
  const r2 = await runExtract({}, { trip: trip2, items: [], today: '2026-12-15', name: 'x', text: '', images: ['data:image/jpeg;base64,AA'] }, { callModel: async () => ({ text: '{"items":[],"problem":"not_travel"}', provider: 'mock' }) });
  assert.equal(r2.rows.length, 0); assert.equal(r2.problem, 'not_travel');
});
console.log(n + ' tests passed');
