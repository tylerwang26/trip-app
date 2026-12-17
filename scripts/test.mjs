// Unit tests for src/ask.js (node scripts/test.mjs).  No network: the model and Overpass are injected.
import assert from 'node:assert/strict';
import { itemsNeedingEstimate, daysNeedingLines, cleanDayLines, cleanItemLines, nightsOf, estimateItems, estimateDive, isDiveItem, diveDays } from '../src/budget.js';
import { imageSize, pickCandidates, researchItem } from '../src/enrich.js';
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

// ---- v0.24 2026-12-16: trip without dates, 6/18-6/21 from the person's own words, weekday decides the year ----
await t('v0.24 parseDateRaw: no trip dates -> next occurrence of the date, weekday picks the year, always flagged', () => {
  const none = { name: 'x', start_date: null, end_date: null }, today = '2026-12-16';
  assert.deepEqual(parseDateRaw('6月18日 週五', none, { today }), { date: '2027-06-18', flag: 'year_from_weekday' });
  assert.deepEqual(parseDateRaw('6 月 21 日 週一', none, { today }), { date: '2027-06-21', flag: 'year_from_weekday' });
  assert.deepEqual(parseDateRaw('6/18', none, { today }), { date: '2027-06-18', flag: 'year_guessed' });
  assert.equal(parseDateRaw('12/15', none, { today }).date, '2027-12-15');           // already past this year -> next year
  assert.equal(parseDateRaw('12/20', none, { today }).date, '2026-12-20');
  assert.equal(parseDateRaw('6月18日 週四', none, { today }).flag, 'year_missing');   // the printed weekday never fits within 3 years -> leave empty
  assert.equal(parseDateRaw('6/18', none).flag, 'year_missing');                      // without "today" nothing is guessed (old behaviour)
});
await t('v0.24 normalizeRow: "6/18-6/21" is split into start and end', () => {
  const none = { name: 'x', start_date: null, end_date: null };
  const r = normalizeRow({ kind: 'sight', title: '沖繩慶良間潛水', date_raw: '6/18-6/21' }, none, '2026-12-16');
  assert.equal(r.date, '2027-06-18'); assert.equal(r.end_date, '2027-06-21'); assert.ok(r.flags.includes('year_guessed'));
  const h = normalizeRow({ kind: 'hotel', title: 'H', date_raw: '6月18日', end_date_raw: '6月21日' }, none, '2026-12-16');
  assert.equal(h.date, '2027-06-18'); assert.equal(h.end_date, '2027-06-21');
});
await t('v0.24 runExtract: note reaches the prompt; empty answer on an image is retried once', async () => {
  const calls = [], answers = ['{"items":[],"problem":"not_travel"}', '{"items":[{"kind":"flight","title":"台北→沖繩","date_raw":"6月18日 週五","time":"18:05"}]}'];
  const r = await runExtract({}, { trip: { name: 'n', dest: '', start_date: null, end_date: null }, items: [], today: '2026-12-16', name: 'a.png', text: '', note: '6/18-6/21 要來安排沖繩慶良間潛水', images: ['data:image/jpeg;base64,AAAA'] },
    { callModel: async (a) => { calls.push(a); return { text: answers[calls.length - 1], provider: 'mock', model: 'm' }; }, geocode: async () => [] });
  assert.equal(calls.length, 2); assert.ok(calls[0].text.includes('慶良間潛水')); assert.equal(r.rows.length, 1); assert.equal(r.rows[0].date, '2027-06-18');
});

// ---- v0.26 2026-12-16: web research after an import ----
await t('v0.26 imageSize: PNG / JPEG / WebP dimensions from the first bytes', () => {
  const png = new Uint8Array(32); png.set([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 7, 0x80, 0, 0, 4, 0x38]);
  assert.deepEqual(imageSize(png), { w: 1920, h: 1080 });
  const jpg = new Uint8Array(40); jpg.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 4, 0x38, 7, 0x80]);
  assert.deepEqual(imageSize(jpg), { w: 1920, h: 1080 });
  assert.equal(imageSize(new Uint8Array(10)), null);
});
await t('v0.26 pickCandidates: old / undated blogs and non-https links are dropped, Chinese titles first', () => {
  const r = pickCandidates({ links: [
    { t: 'Official', u: 'https://hotel.example.com/', k: 'web' }, { t: 'old', u: 'https://a.example.com/1', k: 'blog', year: 2021 },
    { t: 'English post', u: 'https://b.example.com/2', k: 'blog', year: 2025 }, { t: '住宿心得', u: 'https://c.example.com/3', k: 'blog', year: 2026, by: '痞客邦' },
    { t: 'nodate', u: 'https://d.example.com/4', k: 'blog' }, { t: 'http', u: 'http://e.example.com/5', k: 'blog', year: 2026 }, { t: 'dup', u: 'https://hotel.example.com/', k: 'web' }], image: { url: 'https://img.example.com/a.jpg' } }, 2026);
  assert.equal(r.web.length, 1); assert.deepEqual(r.blog.map((x) => x.u), ['https://c.example.com/3', 'https://b.example.com/2']); assert.equal(r.blog[0].by, '痞客邦（2026）'); assert.equal(r.image, 'https://img.example.com/a.jpg');
});
await t('v0.26 researchItem: only links that open (and a big enough exterior photo) are kept', async () => {
  const model = JSON.stringify({ links: [{ t: 'ok', u: 'https://ok.example.com/', k: 'web' }, { t: 'dead', u: 'https://dead.example.com/', k: 'web' }, { t: '好文', u: 'https://blog.example.com/p', k: 'blog', year: 2025 }], image: { url: 'https://img.example.com/small.jpg' } });
  const png = (w) => { const b = new Uint8Array(32); b.set([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, w >> 8, w & 255, 0, 0, 4, 0]); return b; };
  const mk = (w) => async (u) => u.includes('dead') ? { status: 404, body: null } : u.includes('img.') ? new Response(png(w), { headers: { 'content-type': 'image/png' } }) : { status: 200, body: null };
  const deps = (w) => ({ today: '2026-12-16', callModel: async () => ({ output: [{ type: 'message', content: [{ text: model }] }] }), fetch: mk(w) });
  const hotel = { kind: 'hotel', title: 'H' };
  const a = await researchItem({}, hotel, { dest: '那霸' }, deps(1920)); assert.deepEqual(a.links.map((x) => x.u), ['https://ok.example.com/', 'https://blog.example.com/p']); assert.equal(a.image, 'https://img.example.com/small.jpg');
  const b = await researchItem({}, hotel, { dest: '那霸' }, deps(640)); assert.equal(b.image, null);
  const c = await researchItem({}, { kind: 'spot', title: 'S' }, { dest: '那霸' }, deps(1920)); assert.equal(c.image, 'https://img.example.com/small.jpg');          // v0.31: every kind may get a photo
});

// ---- v0.38 2026-12-16: trip budget ----
await t('v0.38 budget: what needs an estimate (costs the person gave are kept, echoes and meals are skipped)', () => {
  const its = [{ id: 'a', kind: 'hotel', title: 'H', date: '2027-01-14', end_date: '2027-01-17', cost: null }, { id: 'b', kind: 'flight', title: 'F', cost: 12000 }, { id: 'c', kind: 'event', title: '入住 H' }, { id: 'd', kind: 'meal', title: '午餐' }, { id: 'e', kind: 'spot', title: '白川鄉', cost: 0 }, { id: 'f', kind: 'doc', title: '護照' }];
  assert.deepEqual(itemsNeedingEstimate(its).map((x) => x.id), ['a', 'e']); assert.equal(nightsOf(its[0]), 3);
  const rows = daysNeedingLines({ start_date: '2027-01-14', end_date: '2027-01-15' }, [{ id: 'm', kind: 'meal', title: '晚餐', date: '2027-01-14', cost: 3000 }, { id: 'x', kind: 'transport', title: '特急', date: '2027-01-15' }]);
  assert.deepEqual(rows.map((r) => r.day + ':' + r.need.join('+')), ['2027-01-14:交通', '2027-01-15:餐飲+交通']); assert.deepEqual(rows[1].separate, ['特急']);
});
await t('v0.38 budget: model output is validated (bad amounts / unknown ids dropped)', () => {
  const rows = [{ day: '2027-01-14', need: ['餐飲', '交通'] }];
  const l = cleanDayLines({ currency: 'jpy', days: [{ day: '2027-01-14', 餐飲: { per_person: 4800.4, basis: '依過去旅程' }, 交通: { amount: -5 } }, { day: '2030-01-01', 餐飲: { amount: 1 } }] }, rows, 'TWD', 5);
  assert.deepEqual(l, [{ day: '2027-01-14', cat: '餐飲', amount: 24002, currency: 'JPY', basis: '依過去旅程', kind: 'habit' }]);
  const i = cleanItemLines({ items: [{ id: 'a', unit_price: 18544, currency: 'JPY', basis: 'x', src: 'https://t.example.com/p', kind: 'agency' }, { id: 'zz', amount: 5 }, { id: 'a', amount: 7 }] }, [{ id: 'a', kind: 'hotel', title: 'H', date: '2027-01-14', end_date: '2027-01-16' }], 'TWD', 5);
  assert.equal(i.length, 1); assert.equal(i[0].amount, 18544 * 2 * 3); assert.equal(i[0].cat, '住宿'); assert.equal(i[0].kind, 'agency');
});
await t('v0.38 budget: an agency quote whose page does not open is demoted to a typical price', async () => {
  const model = JSON.stringify({ items: [{ id: 'a', unit_price: 90000, currency: 'JPY', basis: '報價', src: 'https://dead.example.com/q', kind: 'agency' }] });
  const r = await estimateItems({}, { currency: 'TWD', fx: '{"JPY":0.21}', travelers: 2, name: 'n', dest: 'd' }, [{ id: 'a', kind: 'hotel', title: 'H', date: '2027-01-14' }], { today: '2026-12-16', callModel: async () => ({ output: [{ type: 'message', content: [{ text: model }] }] }), fetch: async () => ({ status: 404, body: null }) });
  assert.equal(r[0].kind, 'typical'); assert.equal(r[0].src, '');
});

await t('v0.39 dive: detection, dive days, source-checked pricing (4 tanks by marginal price, fee claims need the number on the page)', async () => {
  assert.ok(isDiveItem({ kind: 'event', title: '慶良間潛水' })); assert.ok(!isDiveItem({ kind: 'event', title: '浮潛體驗' })); assert.ok(!isDiveItem({ kind: 'meal', title: '潛水後午餐' }));
  assert.equal(diveDays({ title: '慶良間潛水', date: '2027-06-18', end_date: '2027-06-21' }), 2); assert.equal(diveDays({ title: '潛水 3 天', date: '2027-06-18', end_date: '2027-06-21' }), 3);
  const pages = { 'https://s.example.com/p': '2ダイブ 24,500円 3ダイブ 28,500円', 'https://v.example.com/t': '美ら島税 お一人1回100円です' };
  const fetchFn = async (u) => (pages[u] ? { ok: true, status: 200, text: async () => pages[u], body: null } : { ok: false, status: 404, text: async () => '' });
  const answers = [{ fees: [{ label: '美ら島税', currency: 'JPY', unit: 100, per: 'person_trip', quote: '', src: 'https://v.example.com/t', basis: '村公所' }, { label: '偽', currency: 'JPY', unit: 999, per: 'person_trip', src: 'https://v.example.com/t', basis: 'x' }], boat: [], tip: [] }, { shops: [{ shop: 'A', currency: 'JPY', tiers: [{ tanks: 2, price: 24500 }, { tanks: 3, price: 28500 }], boat_included: true, src: 'https://s.example.com/p' }] }];
  let n = 0; const r = await estimateDive({}, { currency: 'TWD', fx: '{"JPY":0.21}', travelers: 2, name: 'n', dest: 'd' }, { id: 'x', kind: 'event', title: '潛水', date: '2027-06-18', end_date: '2027-06-21' }, { today: '2026-12-16', fetch: fetchFn, callModel: async () => ({ output: [{ type: 'message', content: [{ text: JSON.stringify(answers[n++ % 2]) }] }] }) });
  const by = (s) => r.find((l) => l.label.includes(s));
  assert.equal(by('美ら島税').kind, 'source'); assert.equal(by('美ら島税').amount, 100 * 2); assert.equal(by('偽').kind, 'typical');
  assert.equal(by('潛水費').amount, (28500 + 4000) * 2 * 2); assert.equal(by('潛水費').kind, 'source');
});
