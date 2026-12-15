// Unit tests for src/ask.js (node scripts/test.mjs).  No network: the model and Overpass are injected.
import assert from 'node:assert/strict';
import { nominatimUrl, nominatimToElements, buildQuery, parsePlaces, makeProposal, runAsk, distM, MAX_PROPOSALS } from '../src/ask.js';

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
  assert.ok(calls <= 7); assert.ok(r.used.places <= 6); assert.equal(r.answer, 'done');
});
await t('runAsk: request_location ends the round with need_location', async () => {
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: '最近', history: [] }, { callModel: async () => ({ output: [fc('request_location', {}, 'l1')] }) });
  assert.equal(r.need_location, true); assert.ok(r.answer);
});
await t('runAsk: Overpass failure is reported to the model as data, not thrown', async () => {
  let second;
  const r = await runAsk({}, { trip, items, today: '2027-01-03', question: 'q', history: [] }, { overpass: async () => { throw new Error('overpass: down'); },
    callModel: async (b) => { if (!b.input.some((x) => x.type === 'function_call_output')) return { output: [fc('places_near', { lat: 35, lon: 136, category: 'cafe' }, 'p')] }; second = b.input.at(-1).output; return { output: [msg('暫時查不到')] }; } });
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
console.log(n + ' tests passed');
