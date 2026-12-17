// trip-app worker v0.1 2026-12-15 (Tyler: 移植旅遊管理 app —— 匯入行程、機票／入境文件／旅館／景點／交通／費用，家人用 email 登入與編輯).
// One Cloudflare Worker: serves the single-page app (src/app.html) and a small JSON API on D1.
//   Login   POST /api/auth/start {email}  -> 6-digit code by Resend (only for e-mails that belong to a trip, or the ADMIN_EMAILS)
//           POST /api/auth/verify {email, code} -> cookie tp_s (HttpOnly, 30 days; D1 keeps only its SHA-256)
//   Trips   GET/POST /api/trips, GET/PATCH/DELETE /api/trips/:id, GET /api/trips/:id/export, POST /api/trips/:id/import, POST /api/import
//   Route   GET /api/trips/:id/route-link (editor) -> a tokenised URL;  GET /api/route/:token (public, places + coordinates only) feeds Portal 旅遊迷霧
//   Files   POST /api/trips/:id/files?name=x.pdf (raw body, 25 MB, R2)  ·  GET/DELETE /api/files/:id
//   Rows    POST /api/trips/:id/items|expenses, PATCH/DELETE /api/items/:id, /api/expenses/:id
//   Calc    GET/POST /api/trips/:id/calc (v0.19 calculator history, members; v0.20 optional tax-refund line b.tf -> tf_* columns, migration 0012), DELETE /api/calc/:id (own row or owner)
//   Receipt POST /api/trips/:id/receipt {image: data URL} (editors; per-user limits; returns the structured guess, stores nothing)
//   Ask     POST /api/trips/:id/ask {question, loc?, no_loc?, history?} (v0.21; any member may ask, nothing is written; owner/editor add the proposed places through the normal items endpoint)
//   Import  POST /api/trips/:id/extract {name, text | images[]} (v0.22, editors; NDJSON stream; returns preview rows, writes and stores nothing)
//   People  POST /api/trips/:id/members {email, role}, DELETE /api/trips/:id/members/:email   (owner only)
// Roles: owner (everything) / editor (rows + trip details) / viewer (read).  Secrets: RESEND_API_KEY.  Vars: MAIL_FROM, ADMIN_EMAILS (may create the first trip).
import APP_HTML from './app.html';
import { recognize, hasProvider } from './receipt.js';
import { runAsk, hasAskProvider } from './ask.js';
import { runExtract } from './extract.js';
import { researchItem } from './enrich.js';
import { estimateDays, estimateItems, estimateDive, isDiveItem, pastHabits, daysNeedingLines, itemsNeedingEstimate } from './budget.js';

const DAY = 86400e3, SESSION_MS = 30 * DAY, CODE_MS = 10 * 60e3;
const MAX_FILE = 25 * 1024 * 1024;
const FILE_TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', txt: 'text/plain' };
const KINDS = ['flight', 'hotel', 'transport', 'doc', 'spot', 'meal', 'event', 'todo'];
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('');
const okEmail = (e) => typeof e === 'string' && e.length <= 120 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(e);
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });
const bad = (m, s = 400) => json({ ok: false, error: m }, s);
const cookieOf = (req, name) => { const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : null; };
const setCookie = (v, maxAge) => `tp_s=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const str = (v, max) => (v == null ? '' : String(v)).slice(0, max);
const dateOrNull = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const timeOrNull = (v) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v) ? v : null);
const num = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));

async function rate(env, k, slot, limit) {
  const r = await env.DB.prepare('INSERT INTO auth_rate (k, slot, n) VALUES (?, ?, 1) ON CONFLICT(k, slot) DO UPDATE SET n = n + 1 RETURNING n').bind(k, slot).first();
  return Number(r?.n || 0) <= limit;
}
async function sessionUser(req, env) {
  const t = cookieOf(req, 'tp_s'); if (!t || !/^[a-f0-9]{64}$/.test(t)) return null;
  const r = await env.DB.prepare('SELECT email, expires FROM sessions WHERE id = ?').bind(await sha(t)).first().catch(() => null);
  return r && r.expires > Date.now() ? String(r.email) : null;
}
const admins = (env) => String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
// v0.13: somebody who is not a member asks for a code -> remembered as a pending request and the admins get one e-mail (at most once a day per person, 10 a day overall);
// the admin approves / denies it in 設定.  The login form still answers the same either way.
// v0.17: banks whose posted rates are collected (add a bank = a parser in scripts/fetch_rates.mjs + a line here)
const BANKS = [{ id: 'bot', name: '臺灣銀行' }, { id: 'esun', name: '玉山銀行' }, { id: 'ctbc', name: '中國信託' }, { id: 'hncb', name: '華南銀行' }, { id: 'cathay', name: '國泰世華' }, { id: 'fubon', name: '台北富邦' }, { id: 'mega', name: '兆豐銀行' }];
const RATE_FIELDS = ['cash_buy', 'cash_sell', 'spot_buy', 'spot_sell', 'app_sell'];
// v0.15: calendar feed (ICS) of one trip, fetched with an unguessable token (no login: calendar apps cannot log in).  Only title / time / place / address / link / note -
//   never phone numbers, booking numbers or costs.
const icsEsc = (t) => String(t == null ? '' : t).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
function icsFold(line) {
  const enc = new TextEncoder(), dec = new TextDecoder(); let out = [], cur = '', bytes = 0;
  for (const ch of line) { const n = enc.encode(ch).length; if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; } cur += ch; bytes += n; }
  out.push(cur); void dec; return out.join('\r\n ');
}
async function tripIcs(env, t) {
  const rows = (await env.DB.prepare("SELECT id, kind, date, time, end_date, end_time, title, place, address, url, note, status FROM items WHERE trip_id = ? AND date IS NOT NULL AND date != '' AND kind != 'todo' AND kind != 'doc' ORDER BY date, time").bind(t.id).all()).results;
  let fx = {}; try { fx = JSON.parse(t.fx || '{}'); } catch { /* none */ }
  const tz = fx.JPY ? 'Asia/Tokyo' : fx.KRW ? 'Asia/Seoul' : 'Asia/Taipei';
  const d8 = (d) => String(d).replace(/-/g, ''), t6 = (x) => String(x).replace(':', '').padEnd(4, '0').slice(0, 4) + '00';
  const addDay = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//trip-app//旅遊管理//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:' + icsEsc(t.name), 'X-WR-TIMEZONE:' + tz, 'REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H'];
  for (const r of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
    L.push('BEGIN:VEVENT', 'UID:' + r.id + '@trip-app', 'DTSTAMP:' + stamp);
    const isHotel = r.kind === 'hotel';
    if (isHotel || !r.time) {
      const end = r.end_date && /^\d{4}-\d{2}-\d{2}$/.test(r.end_date) && r.end_date > r.date ? r.end_date : addDay(r.date, 1);
      L.push('DTSTART;VALUE=DATE:' + d8(r.date), 'DTEND;VALUE=DATE:' + d8(end));
    } else {
      const ed = r.end_date && /^\d{4}-\d{2}-\d{2}$/.test(r.end_date) ? r.end_date : r.date;
      let st = t6(r.time), en = r.end_time && /^\d{1,2}:\d{2}/.test(r.end_time) ? t6(r.end_time) : '';
      if (!en || (ed === r.date && en <= st)) { const h = Math.min(23, parseInt(st.slice(0, 2), 10) + 1); en = String(h).padStart(2, '0') + st.slice(2); }
      L.push('DTSTART;TZID=' + tz + ':' + d8(r.date) + 'T' + st, 'DTEND;TZID=' + tz + ':' + d8(ed) + 'T' + en);
    }
    L.push('SUMMARY:' + icsEsc((isHotel ? '住宿：' : '') + r.title));
    const loc = [r.place, r.address].filter(Boolean).join('，'); if (loc) L.push('LOCATION:' + icsEsc(loc));
    const desc = [r.note ? String(r.note).slice(0, 600) : '', r.url || ''].filter(Boolean).join('\n'); if (desc) L.push('DESCRIPTION:' + icsEsc(desc));
    L.push('END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.map(icsFold).join('\r\n') + '\r\n';
}
async function noteRequest(env, email, origin) {
  const now = Date.now(), r = await env.DB.prepare('SELECT status, notified_at FROM access_requests WHERE email = ?').bind(email).first();
  if (!r) await env.DB.prepare('INSERT INTO access_requests (email, status, first_at, last_at, count, notified_at) VALUES (?,?,?,?,1,0)').bind(email, 'pending', now, now).run();
  else await env.DB.prepare("UPDATE access_requests SET last_at = ?, count = count + 1, status = CASE WHEN status = 'approved' THEN 'pending' ELSE status END WHERE email = ?").bind(now, email).run();
  if (r && r.status === 'denied') return;
  if (r && now - r.notified_at < 86400000) return;
  const to = admins(env); if (!to.length || !env.RESEND_API_KEY) return;
  if (!(await rate(env, 'notify', new Date().toISOString().slice(0, 10), 10))) return;
  const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'Trip <noreply@example.com>', to, subject: '旅遊管理：有新的登入申請',
      text: email + ' 想登入旅遊管理，但還不是成員。\n到 ' + origin + ' → 設定 →「待審核申請」核准或拒絕。\n（同一個人 24 小時內只通知一次。）' }) }).catch(() => null);
  if (res && res.ok) await env.DB.prepare('UPDATE access_requests SET notified_at = ? WHERE email = ?').bind(now, email).run();
  else console.log('access request mail failed: ' + (res ? res.status : 'fetch'));
}
async function mayLogin(env, email) {
  if (admins(env).includes(email)) return true;
  return !!(await env.DB.prepare('SELECT 1 AS x FROM trip_members WHERE email = ? LIMIT 1').bind(email).first());
}
async function roleOf(env, tripId, email) {
  const r = await env.DB.prepare('SELECT role FROM trip_members WHERE trip_id = ? AND email = ?').bind(tripId, email).first();
  return r ? r.role : null;
}
const MODES = ['foot', 'uber', 'metro', 'train', 'bus', 'car', 'ship', 'plane'];
const canEdit = (role) => role === 'owner' || role === 'editor';

// ---- row cleaners: whitelist + length caps, so a bad client cannot store anything odd ----
function cleanLinks(v) {            // [{t, u, k, by}] -> JSON text (max 8, https only) or null
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v.slice(0, 8)) {
    if (!x || typeof x !== 'object') continue;
    const u = String(x.u || '').trim(); if (!/^https:\/\/[^\s"'<>]{4,490}$/i.test(u)) continue;
    out.push({ t: str(x.t, 90).trim() || u, u, k: x.k === 'blog' ? 'blog' : 'web', by: str(x.by, 40).trim() });
  }
  return out.length ? JSON.stringify(out) : null;
}
function cleanImages(v) {          // [https url, ...] -> JSON text (max 10) or null
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  if (!Array.isArray(v)) return null;
  const out = v.map((u) => String(u || '').trim()).filter((u) => /^https:\/\/[^\s"'<>]{4,490}$/i.test(u)).slice(0, 10);
  return out.length ? JSON.stringify(out) : null;
}
function cleanItem(b, partial = false) {
  const o = {};
  const put = (k, v) => { if (!partial || b[k] !== undefined) o[k] = v; };
  put('kind', KINDS.includes(b.kind) ? b.kind : 'event');
  put('date', dateOrNull(b.date)); put('time', timeOrNull(b.time)); put('end_date', dateOrNull(b.end_date)); put('end_time', timeOrNull(b.end_time));
  put('title', str(b.title, 120).trim());
  for (const [k, n] of [['place', 120], ['address', 200], ['phone', 60], ['url', 400], ['ref', 80], ['note', 2000]]) put(k, str(b[k], n));
  put('status', ['', 'todo', 'booked', 'done'].includes(b.status) ? b.status : '');
  put('cost', num(b.cost)); put('currency', str(b.currency, 6).toUpperCase());
  const lat = num(b.lat), lon = num(b.lon);
  put('lat', lat != null && Math.abs(lat) <= 90 && lon != null && Math.abs(lon) <= 180 ? lat : null); put('lon', lat != null && Math.abs(lat) <= 90 && lon != null && Math.abs(lon) <= 180 ? lon : null);
  put('mode', MODES.includes(b.mode) ? b.mode : null);
  put('image_url', typeof b.image_url === 'string' && /^https:\/\/[^\s"'<>]{4,490}$/i.test(b.image_url.trim()) ? b.image_url.trim() : null);
  put('links', cleanLinks(b.links));
  put('images', cleanImages(b.images));
  put('image_id', typeof b.image_id === 'string' && /^[a-f0-9]{16}$/.test(b.image_id) ? b.image_id : null);
  if (o.url && !/^https?:\/\//i.test(o.url)) o.url = '';          // links only http(s): no javascript: URLs
  return o;
}
function cleanExpense(b, partial = false) {
  const o = {}; const put = (k, v) => { if (!partial || b[k] !== undefined) o[k] = v; };
  put('date', dateOrNull(b.date)); put('category', str(b.category, 20) || '其他'); put('title', str(b.title, 120).trim());
  put('amount', num(b.amount)); put('currency', str(b.currency, 6).toUpperCase()); put('paid_by', str(b.paid_by, 40)); put('note', str(b.note, 500));
  put('file_id', /^[a-f0-9]{16}$/.test(String(b.file_id || '')) ? b.file_id : null);
  return o;
}
function cleanTrip(b, partial = false) {
  const o = {}; const put = (k, v) => { if (!partial || b[k] !== undefined) o[k] = v; };
  put('name', str(b.name, 80).trim()); put('dest', str(b.dest, 80)); put('start_date', dateOrNull(b.start_date)); put('end_date', dateOrNull(b.end_date));
  put('currency', str(b.currency, 6).toUpperCase() || 'TWD'); put('note', str(b.note, 4000));
  put('travelers', Math.max(1, Math.min(50, Math.round(num(b.travelers) || 1))));
  if (partial && b.sug_done !== undefined) o.sug_done = JSON.stringify((Array.isArray(b.sug_done) ? b.sug_done : []).map((x) => str(x, 40)).slice(0, 20));      // v0.26: suggestion groups already auto-added
  if (!partial || b.fx !== undefined) {
    let fx = b.fx; if (typeof fx === 'string') { try { fx = JSON.parse(fx); } catch { fx = {}; } }
    const clean = {}; for (const [k, v] of Object.entries(fx && typeof fx === 'object' ? fx : {})) if (/^[A-Z]{3}$/.test(k) && num(v) > 0) clean[k] = num(v);
    o.fx = JSON.stringify(clean);
  }
  return o;
}

async function insertItem(env, tripId, o, who, now) {
  const id = hex(8);
  await env.DB.prepare('INSERT INTO items (id, trip_id, kind, date, time, end_date, end_time, title, place, address, phone, url, ref, status, note, cost, currency, lat, lon, image_id, mode, image_url, links, images, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, tripId, o.kind, o.date, o.time, o.end_date, o.end_time, o.title, o.place, o.address, o.phone, o.url, o.ref, o.status, o.note, o.cost, o.currency, o.lat, o.lon, o.image_id, o.mode, o.image_url, o.links, o.images, who, now).run();
  return id;
}
async function insertExpense(env, tripId, o, who, now) {
  const id = hex(8);
  await env.DB.prepare('INSERT INTO expenses (id, trip_id, date, category, title, amount, currency, paid_by, note, updated_by, updated_at, file_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, tripId, o.date, o.category, o.title, o.amount, o.currency, o.paid_by, o.note, who, now, o.file_id || null).run();
  return id;
}
async function createTrip(env, who, pkg) {
  const t = cleanTrip(pkg.trip || pkg); if (!t.name) throw new Error('請填旅程名稱');
  const id = hex(8), now = Date.now();
  await env.DB.prepare('INSERT INTO trips (id, name, dest, start_date, end_date, currency, fx, travelers, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, t.name, t.dest, t.start_date, t.end_date, t.currency, t.fx, t.travelers, t.note, who, now).run();
  await env.DB.prepare("INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (?, ?, 'owner', ?)").bind(id, who, now).run();
  return id;
}
async function importRows(env, tripId, pkg, who) {
  const now = Date.now(); let ni = 0, ne = 0;
  for (const it of (Array.isArray(pkg.items) ? pkg.items : []).slice(0, 500)) { const o = cleanItem(it); if (!o.title) continue; o.image_id = null; await insertItem(env, tripId, o, who, now); ni++; }
  for (const ex of (Array.isArray(pkg.expenses) ? pkg.expenses : []).slice(0, 500)) { const o = cleanExpense(ex); if (!o.title || o.amount == null || !o.currency) continue; await insertExpense(env, tripId, o, who, now); ne++; }
  for (const m of (Array.isArray(pkg.members) ? pkg.members : []).slice(0, 20)) {
    const e = String(m.email || '').trim().toLowerCase(); if (!okEmail(e)) continue;
    await env.DB.prepare('INSERT OR IGNORE INTO trip_members (trip_id, email, role, added_at) VALUES (?,?,?,?)').bind(tripId, e, ['editor', 'viewer'].includes(m.role) ? m.role : 'editor', now).run();
  }
  return { items: ni, expenses: ne };
}

async function route(req, env) {
  const url = new URL(req.url), p = url.pathname, m = req.method;
  if (!p.startsWith('/api/')) {
    if (p === '/' || p === '/index.html') return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
    if ((p.startsWith('/icons/') || p === '/favicon.ico') && env.ASSETS) return env.ASSETS.fetch(p === '/favicon.ico' ? new Request(new URL('/icons/favicon.ico', req.url), req) : req);      // v0.3.1: PWA icons + manifest (public/icons)
    if (p.startsWith('/pdfjs/') && env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('Not found', { status: 404 });
  }
  // CSRF guard: a state-changing request must come from this site (SameSite=Lax cookie plus an Origin check)
  if (m !== 'GET' && m !== 'HEAD') { const o = req.headers.get('origin'); if (o && o !== url.origin) return bad('forbidden', 403); }

  // ---- login ----
  if (p === '/api/auth/start' && m === 'POST') {
    if (!env.RESEND_API_KEY) return bad('尚未設定寄信金鑰（RESEND_API_KEY）', 503);
    const b = await req.json().catch(() => ({})), email = String(b.email || '').trim().toLowerCase();
    if (!okEmail(email)) return bad('請輸入正確的 email');
    const ip = req.headers.get('cf-connecting-ip') || 'x', hour = new Date().toISOString().slice(0, 13), day = hour.slice(0, 10);
    if (!(await rate(env, 'ip:' + ip, hour, 10)) || !(await rate(env, 'to:' + email, hour, 5)) || !(await rate(env, 'all', day, 90))) return bad('寄送次數太多，請稍後再試', 429);
    if (await mayLogin(env, email)) {                // same answer either way, so the form cannot be used to find out who is a member
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      await env.DB.prepare('INSERT INTO login_codes (email, hash, expires, tries) VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET hash = excluded.hash, expires = excluded.expires, tries = 0').bind(email, await sha(email + ':' + code), Date.now() + CODE_MS).run();
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM || 'Trip <noreply@example.com>', to: [email], subject: '旅遊管理登入驗證碼 ' + code,
          text: '你的旅遊管理登入驗證碼是 ' + code + '，10 分鐘內有效。\n如果不是你本人要登入，請忽略這封信。' }) });
      if (!r.ok) { console.log('Resend failed: HTTP ' + r.status); return bad('驗證信寄不出去，請稍後再試', 502); }
    }
    else await noteRequest(env, email, url.origin).catch((e) => console.log('noteRequest: ' + (e && e.message)));
    return json({ ok: true });
  }
  if (p === '/api/auth/verify' && m === 'POST') {
    const b = await req.json().catch(() => ({})), email = String(b.email || '').trim().toLowerCase(), code = String(b.code || '').replace(/\D/g, '');
    if (!okEmail(email) || code.length !== 6) return bad('請輸入 6 位數驗證碼');
    const r = await env.DB.prepare('SELECT hash, expires, tries FROM login_codes WHERE email = ?').bind(email).first();
    if (!r || r.expires < Date.now() || r.tries >= 5) return bad('驗證碼已過期或試太多次，請重新寄一次');
    if (r.hash !== await sha(email + ':' + code)) { await env.DB.prepare('UPDATE login_codes SET tries = tries + 1 WHERE email = ?').bind(email).run(); return bad('驗證碼不對'); }
    await env.DB.prepare('DELETE FROM login_codes WHERE email = ?').bind(email).run();
    const t = hex(32), now = Date.now();
    await env.DB.prepare('INSERT INTO sessions (id, email, created, expires, ua) VALUES (?,?,?,?,?)').bind(await sha(t), email, now, now + SESSION_MS, (req.headers.get('user-agent') || '').slice(0, 200)).run();
    env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(now).run().catch(() => {});
    return json({ ok: true }, 200, { 'set-cookie': setCookie(t, SESSION_MS / 1000) });
  }
  if (p === '/api/auth/logout' && m === 'POST') {
    const t = cookieOf(req, 'tp_s'); if (t && /^[a-f0-9]{64}$/.test(t)) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha(t)).run().catch(() => {});
    return json({ ok: true }, 200, { 'set-cookie': setCookie('', 0) });
  }

  if (p === '/api/rates/push' && m === 'POST') {          // v0.17: called by the daily collector on Tyler's PC, authenticated by the RATES_TOKEN secret
    const tok = req.headers.get('x-rates-token') || '';
    if (!env.RATES_TOKEN || tok.length !== env.RATES_TOKEN.length || (await sha(tok)) !== (await sha(env.RATES_TOKEN))) return bad('forbidden', 403);
    const b = await req.json().catch(() => ({}));
    if (!BANKS.some((x) => x.id === b.bank) || !b.rates || typeof b.rates !== 'object') return bad('bad body');
    const upd = Number.isFinite(Number(b.updated)) && Number(b.updated) > 0 ? Number(b.updated) : Date.now(), st = [];
    for (const [cur, r] of Object.entries(b.rates).slice(0, 80)) {
      if (!/^[A-Z]{3}$/.test(cur) || !r || typeof r !== 'object') continue;
      const v = RATE_FIELDS.map((f) => { const n = Number(r[f]); return Number.isFinite(n) && n > 0 ? n : null; });
      if (v.every((x) => x === null)) continue;
      st.push(env.DB.prepare('INSERT INTO bank_rates (bank, cur, cash_buy, cash_sell, spot_buy, spot_sell, app_sell, updated) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(bank, cur) DO UPDATE SET cash_buy=excluded.cash_buy, cash_sell=excluded.cash_sell, spot_buy=excluded.spot_buy, spot_sell=excluded.spot_sell, app_sell=excluded.app_sell, updated=excluded.updated').bind(b.bank, cur, ...v, upd));
    }
    if (st.length) await env.DB.batch(st);
    return json({ ok: true, saved: st.length });
  }
  let cm;
  if (m === 'GET' && (cm = p.match(/^\/api\/cal\/([a-f0-9]{32})\.ics$/))) {          // v0.15: calendar feed
    const t = await env.DB.prepare('SELECT id, name, fx FROM trips WHERE cal_token = ?').bind(cm[1]).first();
    if (!t) return new Response('not found', { status: 404 });
    return new Response(await tripIcs(env, t), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300', 'content-disposition': 'inline; filename="trip.ics"' } });
  }
  // Read-only route for Portal 旅遊迷霧: places + coordinates only (no notes, phones or bookings), fetched with an unguessable token
  let rm;
  if (m === 'GET' && (rm = p.match(/^\/api\/route\/([a-f0-9]{32})$/))) {
    const t = await env.DB.prepare('SELECT id, name FROM trips WHERE route_token = ?').bind(rm[1]).first();
    if (!t) return bad('not found', 404);
    const r = await env.DB.prepare("SELECT title, kind, date, time, lat, lon FROM items WHERE trip_id = ? AND lat IS NOT NULL AND kind IN ('spot','hotel','event','meal','flight') ORDER BY date, COALESCE(time, CASE kind WHEN 'hotel' THEN '20:00' WHEN 'flight' THEN '13:00' ELSE '12:00' END), rowid").bind(t.id).all();
    return json({ ok: true, name: t.name, points: r.results }, 200, { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
  }
  const me = await sessionUser(req, env);
  if (p === '/api/me') return me ? json({ ok: true, email: me, admin: admins(env).includes(me) }) : bad('login', 401);
  if (p === '/api/rates' && m === 'GET') {          // v0.17: every member sees the collected rates and their own bank choice
    if (!me) return bad('login', 401);
    const [rs, ub] = await Promise.all([env.DB.prepare('SELECT bank, cur, cash_buy, cash_sell, spot_buy, spot_sell, app_sell, updated FROM bank_rates').all(), env.DB.prepare('SELECT banks FROM user_banks WHERE email = ?').bind(me).first()]);
    let sel = []; try { sel = JSON.parse((ub && ub.banks) || '[]'); } catch { /* none */ }
    if (!ub) sel = ['bot'];
    return json({ ok: true, banks: BANKS, selected: sel.filter((x) => BANKS.some((b) => b.id === x)), rates: rs.results });
  }
  if (p === '/api/me/banks' && m === 'PUT') {
    if (!me) return bad('login', 401);
    const b = await req.json().catch(() => ({})), sel = (Array.isArray(b.banks) ? b.banks : []).filter((x) => BANKS.some((k) => k.id === x));
    await env.DB.prepare('INSERT INTO user_banks (email, banks) VALUES (?,?) ON CONFLICT(email) DO UPDATE SET banks = excluded.banks').bind(me, JSON.stringify(sel)).run();
    return json({ ok: true });
  }
  if (p === '/api/admin/matrix' && m === 'GET') {          // v0.16 admins only: every trip, every member
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const [tr, mem] = await Promise.all([
      env.DB.prepare('SELECT id, name, start_date FROM trips ORDER BY start_date DESC').all(),
      env.DB.prepare('SELECT trip_id, email, role FROM trip_members').all()]);
    return json({ ok: true, trips: tr.results, members: mem.results });
  }
  if (p === '/api/admin/access' && m === 'POST') {          // v0.16 admins only: {email, trip_id, role: owner|editor|viewer|none}
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const b = await req.json().catch(() => ({})), email = String(b.email || '').trim().toLowerCase(), tid = String(b.trip_id || '');
    if (!okEmail(email)) return bad('請輸入正確的 email');
    const tr = await env.DB.prepare('SELECT id FROM trips WHERE id = ?').bind(tid).first(); if (!tr) return bad('找不到旅程', 404);
    const cur = await env.DB.prepare('SELECT role FROM trip_members WHERE trip_id = ? AND email = ?').bind(tid, email).first();
    if (cur && cur.role === 'owner' && b.role !== 'owner') {            // a trip must keep at least one owner
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_members WHERE trip_id = ? AND role = 'owner'").bind(tid).first();
      if (n.n <= 1) return bad('這個旅程只剩一位擁有者，不能降級或移除');
    }
    if (b.role === 'none') await env.DB.prepare('DELETE FROM trip_members WHERE trip_id = ? AND email = ?').bind(tid, email).run();
    else {
      const role = ['owner', 'editor', 'viewer'].includes(b.role) ? b.role : 'viewer';
      await env.DB.prepare('INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (?,?,?,?) ON CONFLICT(trip_id, email) DO UPDATE SET role = excluded.role').bind(tid, email, role, Date.now()).run();
      await env.DB.prepare("UPDATE access_requests SET status = 'approved' WHERE email = ?").bind(email).run();
    }
    return json({ ok: true });
  }
  if (p === '/api/access-requests' && m === 'GET') {          // admins only: pending requests
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const r = await env.DB.prepare("SELECT email, first_at, last_at, count FROM access_requests WHERE status = 'pending' ORDER BY last_at DESC LIMIT 50").all();
    return json({ ok: true, requests: r.results });
  }
  if (p === '/api/access-requests/decide' && m === 'POST') {   // admins only: {email, action: approve|deny, role: editor|viewer, trip_id}
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const b = await req.json().catch(() => ({})), email = String(b.email || '').trim().toLowerCase();
    const row = await env.DB.prepare('SELECT status FROM access_requests WHERE email = ?').bind(email).first(); if (!row) return bad('找不到這個申請', 404);
    if (b.action === 'deny') { await env.DB.prepare("UPDATE access_requests SET status = 'denied' WHERE email = ?").bind(email).run(); return json({ ok: true }); }
    if (b.action !== 'approve') return bad('bad action');
    const role = b.role === 'viewer' ? 'viewer' : 'editor', tid = String(b.trip_id || '');
    const tr = await env.DB.prepare('SELECT t.id FROM trips t JOIN trip_members tm ON tm.trip_id = t.id WHERE t.id = ? AND tm.email = ? AND tm.role = ?').bind(tid, me, 'owner').first(); if (!tr) return bad('只有旅程的擁有者可以核准', 403);
    await env.DB.prepare('INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (?,?,?,?) ON CONFLICT(trip_id, email) DO UPDATE SET role = excluded.role').bind(tid, email, role, Date.now()).run();
    await env.DB.prepare("UPDATE access_requests SET status = 'approved' WHERE email = ?").bind(email).run();
    return json({ ok: true });
  }
  if (!me) return bad('login', 401);

  // ---- my home (v0.4): one saved place per user, used to plan home <-> first/last stop transport ----
  if (p === '/api/me/home' && m === 'GET') {
    const h = await env.DB.prepare('SELECT label, lat, lon FROM user_home WHERE email = ?').bind(me).first();
    return json({ ok: true, home: h || null });
  }
  if (p === '/api/me/home' && (m === 'PUT' || m === 'DELETE')) {
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM user_home WHERE email = ?').bind(me).run(); return json({ ok: true }); }
    const b = await req.json().catch(() => ({})), lat = Number(b.lat), lon = Number(b.lon);
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return bad('座標不正確');
    await env.DB.prepare('INSERT INTO user_home (email, label, lat, lon, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET label=excluded.label, lat=excluded.lat, lon=excluded.lon, updated_at=excluded.updated_at')
      .bind(me, String(b.label || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 200), lat, lon, Date.now()).run();
    return json({ ok: true });
  }
  if (p === '/api/geocode' && m === 'GET') {                // address -> coordinates (Nominatim, only the typed text is sent; logged-in users only)
    const q = (url.searchParams.get('q') || '').trim().slice(0, 200); if (q.length < 2) return bad('請輸入地址');
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=zh-TW&q=' + encodeURIComponent(q), { headers: { 'user-agent': 'trip-app-geocoder/1.0', accept: 'application/json' } }).catch(() => null);
    if (!r || !r.ok) return bad('地址查詢暫時不能用，請改填座標', 502);
    const j = await r.json().catch(() => []);
    return json({ ok: true, results: (Array.isArray(j) ? j : []).slice(0, 5).map((x) => ({ label: String(x.display_name || '').slice(0, 200), lat: Number(x.lat), lon: Number(x.lon) })).filter((x) => isFinite(x.lat) && isFinite(x.lon)) });
  }

  if (p === '/api/place-media' && m === 'GET') {            // v0.9: place name -> a freely licensed photo + Wikipedia page (Wikipedia zh/ja/en; only the typed place name is sent; logged-in users only)
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120); if (q.length < 2) return bad('請輸入地點名稱');
    for (const lang of ['zh', 'ja', 'en']) {
      const r = await fetch('https://' + lang + '.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrlimit=1&prop=pageimages%7Cinfo&inprop=url&piprop=thumbnail&pithumbsize=1920&redirects=1&gsrsearch=' + encodeURIComponent(q), { headers: { 'user-agent': 'trip-app-media/1.0 (family trip planner)', accept: 'application/json' } }).catch(() => null);
      if (!r || !r.ok) continue;
      const j = await r.json().catch(() => null), pg = j && j.query && j.query.pages ? Object.values(j.query.pages)[0] : null;
      if (pg && pg.thumbnail && pg.thumbnail.width >= 1000 && /^https:\/\//.test(pg.thumbnail.source || '')) return json({ ok: true, image: pg.thumbnail.source, title: String(pg.title || '').slice(0, 90), page: /^https:\/\//.test(pg.fullurl || '') ? pg.fullurl : null, lang });
    }
    return json({ ok: true, image: null });
  }

  // ---- trips ----
  if (p === '/api/trips' && m === 'GET') {
    const r = await env.DB.prepare(`SELECT id, name, dest, start_date, end_date, travelers, role, cover, n_items, (h LIKE '%潛水%' OR h LIKE '%浮潛%' OR h LIKE '%scuba%' OR h LIKE '%diving%' OR h LIKE '%dive%') AS dive FROM (SELECT t.id, t.name, t.dest, t.start_date, t.end_date, t.travelers, tm.role, (SELECT COALESCE(i.image_url, '/api/files/' || i.image_id) FROM items i WHERE i.trip_id = t.id AND (i.image_url IS NOT NULL OR i.image_id IS NOT NULL) ORDER BY (i.kind = 'hotel') DESC, i.date LIMIT 1) AS cover, (SELECT COUNT(*) FROM items i WHERE i.trip_id = t.id AND i.kind NOT IN ('doc', 'todo')) AS n_items, (t.name || ' ' || t.dest || ' ' || t.note || ' ' || IFNULL((SELECT group_concat(i.title, ' ') FROM items i WHERE i.trip_id = t.id), '')) AS h FROM trips t JOIN trip_members tm ON tm.trip_id = t.id WHERE tm.email = ?) ORDER BY start_date DESC`).bind(me).all();
    return json({ ok: true, trips: r.results });
  }
  if (p === '/api/trips' && m === 'POST') {
    if (!admins(env).includes(me) && !(await mayLogin(env, me))) return bad('forbidden', 403);
    const b = await req.json().catch(() => ({}));
    try { return json({ ok: true, id: await createTrip(env, me, b) }); } catch (e) { return bad(e.message); }
  }
  if (p === '/api/import' && m === 'POST') {                  // a whole trip package -> a NEW trip owned by me
    const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return bad('不是有效的 JSON');
    try { const id = await createTrip(env, me, b); const n = await importRows(env, id, b, me); return json({ ok: true, id, ...n }); } catch (e) { return bad(e.message); }
  }
  let mm;
  if ((mm = p.match(/^\/api\/trips\/([a-f0-9]{16})(?:\/(.*))?$/))) {
    const tid = mm[1], sub = mm[2] || '', role = await roleOf(env, tid, me);
    if (!role) return bad('not found', 404);
    if (sub === '' && m === 'GET') {
      const [t, items, exps, mem, files, lm, bud] = await Promise.all([
        env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(tid).first(),
        env.DB.prepare('SELECT * FROM items WHERE trip_id = ? ORDER BY date, time, title').bind(tid).all(),
        env.DB.prepare('SELECT * FROM expenses WHERE trip_id = ? ORDER BY date, updated_at').bind(tid).all(),
        env.DB.prepare('SELECT email, role FROM trip_members WHERE trip_id = ? ORDER BY added_at').bind(tid).all(),
        env.DB.prepare('SELECT id, name, mime, size, note, created_by, created_at FROM files WHERE trip_id = ? ORDER BY created_at, name').bind(tid).all(),
        env.DB.prepare('SELECT leg_key, mode FROM leg_modes WHERE trip_id = ?').bind(tid).all(),
        env.DB.prepare('SELECT * FROM budget_lines WHERE trip_id = ? ORDER BY day, cat').bind(tid).all()]);
      if (t) { delete t.route_token; delete t.cal_token; }
      return json({ ok: true, role, me, trip: t, items: items.results, expenses: exps.results, members: mem.results, files: files.results, legmodes: Object.fromEntries(lm.results.map((x) => [x.leg_key, x.mode])), budget: bud.results });
    }
    if (sub === '' && m === 'PATCH') {
      if (!canEdit(role)) return bad('forbidden', 403);
      const o = cleanTrip(await req.json().catch(() => ({})), true); if (o.name === '') return bad('旅程名稱不能空白');
      const ks = Object.keys(o); if (!ks.length) return json({ ok: true });
      await env.DB.prepare(`UPDATE trips SET ${ks.map((k) => k + ' = ?').join(', ')} WHERE id = ?`).bind(...ks.map((k) => o[k]), tid).run();
      return json({ ok: true });
    }
    if (sub === '' && m === 'DELETE') {
      if (role !== 'owner') return bad('forbidden', 403);
      await env.DB.batch([env.DB.prepare('DELETE FROM items WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM expenses WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM calc_history WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM files WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM leg_modes WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM trip_members WHERE trip_id = ?').bind(tid), env.DB.prepare('DELETE FROM trips WHERE id = ?').bind(tid)]);
      if (env.FILES) { const l = await env.FILES.list({ prefix: 'trips/' + tid + '/' }); if (l.objects.length) await env.FILES.delete(l.objects.map((x) => x.key)); }
      return json({ ok: true });
    }
    if (sub === 'export' && m === 'GET') {
      const [t, items, exps] = await Promise.all([env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(tid).first(), env.DB.prepare('SELECT * FROM items WHERE trip_id = ? ORDER BY date, time').bind(tid).all(), env.DB.prepare('SELECT * FROM expenses WHERE trip_id = ? ORDER BY date').bind(tid).all()]);
      const strip = (r) => { const { id, trip_id, updated_by, updated_at, ...rest } = r; return rest; };
      return json({ trip: { name: t.name, dest: t.dest, start_date: t.start_date, end_date: t.end_date, currency: t.currency, fx: JSON.parse(t.fx || '{}'), travelers: t.travelers, note: t.note }, items: items.results.map(strip), expenses: exps.results.map(strip) });
    }
    if (sub === 'import' && m === 'POST') {
      if (!canEdit(role)) return bad('forbidden', 403);
      const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return bad('不是有效的 JSON');
      return json({ ok: true, ...(await importRows(env, tid, { items: b.items, expenses: b.expenses }, me)) });
    }
    if ((sub === 'items' || sub === 'expenses') && m === 'POST') {
      if (!canEdit(role)) return bad('forbidden', 403);
      const b = await req.json().catch(() => ({})), now = Date.now();
      if (sub === 'items') { const o = cleanItem(b); if (!o.title) return bad('請填標題'); return json({ ok: true, id: await insertItem(env, tid, o, me, now) }); }
      const o = cleanExpense(b); if (!o.title || o.amount == null || !o.currency) return bad('請填項目、金額與幣別');
      if (o.file_id && !(await env.DB.prepare('SELECT 1 x FROM files WHERE id = ? AND trip_id = ?').bind(o.file_id, tid).first())) o.file_id = null;
      return json({ ok: true, id: await insertExpense(env, tid, o, me, now) });
    }
    if (sub === 'calc' && m === 'GET') {              // v0.19: every member sees the saved calculations of this trip, newest first
      const r = await env.DB.prepare('SELECT * FROM calc_history WHERE trip_id = ? ORDER BY created_at DESC LIMIT 200').bind(tid).all();
      return json({ ok: true, rows: r.results, me });
    }
    if (sub === 'calc' && m === 'POST') {
      const b = await req.json().catch(() => ({})), amount = num(b.amount), cur = str(b.currency, 6).toUpperCase();
      if (amount == null || !/^[A-Z]{3}$/.test(cur)) return bad('金額或幣別不正確');
      if (!(await rate(env, 'calc:' + me, new Date().toISOString().slice(0, 10), 300))) return bad('今天儲存太多筆了', 429);
      let ex = '{}'; try { ex = JSON.stringify(b.extras && typeof b.extras === 'object' ? b.extras : {}).slice(0, 600); } catch { /* none */ }
      const id = hex(8);
      // v0.20: optional tax-refund line (b.tf = {country, store, day, rate, pretax, tax}); validated, otherwise stored as "not a refund line"
      const tf = b.tf && typeof b.tf === 'object' ? b.tf : null, tfOk = tf && /^[A-Z]{2}$/.test(String(tf.country || '')) && /^\d{4}-\d{2}-\d{2}$/.test(String(tf.day || '')) && num(tf.pretax) != null && num(tf.tax) != null && num(tf.rate) != null && num(tf.pretax) >= 0 && num(tf.tax) >= 0;
      await env.DB.prepare('INSERT INTO calc_history (id, trip_id, created_by, created_at, label, expr, amount, currency, twd, rate, bank, rate_type, extras, tf_country, tf_store, tf_day, tf_rate, tf_pretax, tf_tax) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(id, tid, me, Date.now(), str(b.label, 80).trim(), str(b.expr, 120), amount, cur, num(b.twd), num(b.rate), str(b.bank, 20), str(b.rate_type, 20), ex,
          tfOk ? tf.country : '', tfOk ? str(tf.store, 60).trim().toLowerCase() : '', tfOk ? tf.day : '', tfOk ? num(tf.rate) : null, tfOk ? num(tf.pretax) : null, tfOk ? num(tf.tax) : null).run();
      return json({ ok: true, id });
    }
    if (sub === 'receipt' && m === 'POST') {         // v0.19: photo (data URL, already shrunk by the browser) -> structured guess.  Nothing is stored; the client decides whether to keep the photo.
      if (!canEdit(role)) return bad('forbidden', 403);
      if (!hasProvider(env)) return bad('尚未設定辨識金鑰', 503);
      const len = Number(req.headers.get('content-length') || 0); if (len > 4 * 1024 * 1024) return bad('照片太大，請重拍或縮小', 413);
      const b = await req.json().catch(() => ({})), img = String(b.image || '');
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 3.6 * 1024 * 1024) return bad('請用 JPG／PNG／WebP 照片（iPhone 的 HEIC 請先用相機直接拍）');
      const hour = new Date().toISOString().slice(0, 13), day = hour.slice(0, 10);
      if (!(await rate(env, 'rcpt-h:' + me, hour, 15)) || !(await rate(env, 'rcpt-d:' + me, day, 40)) || !(await rate(env, 'rcpt-all', day, 300))) return bad('今天辨識的次數用完了，明天再試或手動輸入', 429);
      const curs = Array.isArray(b.currencies) ? b.currencies.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)).slice(0, 6) : [];
      try { return json({ ok: true, r: await recognize(env, img, curs) }); }
      catch (e) { console.log('receipt error', e && e.message); return bad('辨識服務暫時失敗，請稍後再試或手動輸入', 502); }
    }
    if (sub === 'ask' && m === 'POST') {             // v0.21: AI ask box (src/ask.js).  Only proposes; the browser adds an item through POST /items after a tap.
      if (!hasAskProvider(env)) return bad('尚未設定 AI 金鑰', 503);
      const b = await req.json().catch(() => ({})), question = String(b.question || '').trim();
      if (question.length < 2 || question.length > 500) return bad('請輸入 2–500 字的問題');
      const hour = new Date().toISOString().slice(0, 13), day = hour.slice(0, 10);
      if (!(await rate(env, 'ask-h:' + me, hour, 12)) || !(await rate(env, 'ask-d:' + me, day, 40)) || !(await rate(env, 'ask-all', day, 300))) return bad('今天問 AI 的次數用完了，明天再試', 429);
      const [t, its] = await Promise.all([env.DB.prepare('SELECT name, dest, start_date, end_date FROM trips WHERE id = ?').bind(tid).first(), env.DB.prepare('SELECT id, kind, date, time, title, lat, lon FROM items WHERE trip_id = ? ORDER BY date, time').bind(tid).all()]);
      const la = Number(b.loc && b.loc.lat), lo = Number(b.loc && b.loc.lon), hasLoc = b.loc && isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
      const ctx = { trip: t, items: its.results, today: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), question, noLoc: !!b.no_loc,
        loc: hasLoc ? { lat: Math.round(la * 1000) / 1000, lon: Math.round(lo * 1000) / 1000 } : null,           // rounded to ~100 m, never stored
        history: Array.isArray(b.history) ? b.history.slice(-6).map((h) => ({ role: h && h.role, text: str(h && h.text, 1200) })) : [] };
      if (b.stream === true) {                           // v0.21.1: NDJSON stream (status lines + keepalive pings + one final line) so a phone connection never sits idle
        const NL = String.fromCharCode(10), { readable, writable } = new TransformStream(), w = writable.getWriter(), enc = new TextEncoder();
        const send = (o) => w.write(enc.encode(JSON.stringify(o) + NL)).catch(() => {});
        const ka = setInterval(() => { send({ t: 'ping' }); }, 4000);
        (async () => {
          try { await send({ t: 'status', text: '開始查詢…' }); const r = await runAsk(env, ctx, { onStatus: (x) => { send({ t: 'status', text: x }); } }); await send({ t: 'done', ok: true, role, ...r }); }
          catch (e) { console.log('ask error', e && e.message); await send({ t: 'error', error: e && e.timeout ? 'AI 想太久了，請換個問法再試一次' : 'AI 服務暫時失敗，請稍後再試' }); }
          finally { clearInterval(ka); w.close().catch(() => {}); }
        })();
        return new Response(readable, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
      }
      try { return json({ ok: true, role, ...(await runAsk(env, ctx)) }); }
      catch (e) { console.log('ask error', e && e.message); return bad(e && e.timeout ? 'AI 想太久了，請換個問法再試一次' : 'AI 服務暫時失敗，請稍後再試', 502); }
    }
    if (sub === 'budget' && m === 'POST') {          // v0.38: estimate the missing parts of the budget (client calls it in small steps: mode day, then mode items with <= 5 ids)
      if (!canEdit(role)) return bad('forbidden', 403);
      if (!hasAskProvider(env)) return bad('尚未設定 AI 金鑰', 503);
      if (!(await rate(env, 'bud-h:' + me, Math.floor(Date.now() / 3600e3), 40))) return bad('估價太頻繁，請稍後再試', 429);
      const b = await req.json().catch(() => ({}));
      const trip = await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(tid).first(), its = (await env.DB.prepare('SELECT * FROM items WHERE trip_id = ?').bind(tid).all()).results, now = Date.now();
      const put = async (l) => env.DB.prepare('INSERT INTO budget_lines (id, trip_id, item_id, day, cat, label, amount, currency, basis, src, kind, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').bind(hex(8), tid, l.item_id || null, l.day || null, l.cat, l.label || l.cat, l.amount, l.currency, l.basis || '', l.src || '', l.kind || 'typical', now).run();
      try {
        if (b.mode === 'day') {
          const rows = daysNeedingLines(trip, its.filter((i) => !(i.kind === 'doc' || i.kind === 'todo')));
          const keep = new Set((await env.DB.prepare("SELECT day, cat FROM budget_lines WHERE trip_id = ? AND item_id IS NULL AND kind = 'manual'").bind(tid).all()).results.map((x) => x.day + '|' + x.cat));
          const todo = rows.map((r) => ({ ...r, need: r.need.filter((c) => !keep.has(r.day + '|' + c)) })).filter((r) => r.need.length).slice(0, 14);
          if (!todo.length) return json({ ok: true, lines: 0 });
          const lines = await estimateDays(env, trip, todo, await pastHabits(env, me, tid));
          for (const r of todo) await env.DB.prepare("DELETE FROM budget_lines WHERE trip_id = ? AND item_id IS NULL AND day = ? AND kind != 'manual'").bind(tid, r.day).run();
          for (const l of lines) await put({ ...l, label: l.cat === '餐飲' ? '當天餐飲' : '當天市區交通' });
          return json({ ok: true, lines: lines.length });
        }
        if (b.mode === 'items') {
          const ids = new Set((Array.isArray(b.ids) ? b.ids : []).map(String).slice(0, 3));
          const todo = itemsNeedingEstimate(its).filter((i) => ids.has(i.id));
          if (!todo.length) return json({ ok: true, lines: 0 });
          const lines = await estimateItems(env, trip, todo);
          for (const l of lines) { await env.DB.prepare("DELETE FROM budget_lines WHERE trip_id = ? AND item_id = ? AND kind != 'manual'").bind(tid, l.item_id).run(); await put(l); }
          return json({ ok: true, lines: lines.length });
        }
        if (b.mode === 'dive') {
          const it = its.find((i) => i.id === String(b.id) && isDiveItem(i)); if (!it) return json({ ok: true, lines: 0 });
          const lines = await estimateDive(env, trip, it);
          await env.DB.prepare("DELETE FROM budget_lines WHERE trip_id = ? AND item_id = ? AND kind != 'manual'").bind(tid, it.id).run();
          for (const l of lines) await put(l);
          return json({ ok: true, lines: lines.length });
        }
        return bad('mode?');
      } catch (e) { console.log('budget failed', String(e && e.message).slice(0, 200)); return json({ ok: true, lines: 0, failed: true }); }
    }
    if (sub === 'extract' && m === 'POST') {          // v0.22: 匯入圖片／PDF -> preview rows.  Files are processed in memory only.
      if (!canEdit(role)) return bad('forbidden', 403);
      if (!hasProvider(env)) return bad('尚未設定辨識金鑰', 503);
      const len = Number(req.headers.get('content-length') || 0); if (len > 4.6 * 1024 * 1024) return bad('檔案內容太大，請少選幾頁或縮小照片', 413);
      const b = await req.json().catch(() => ({})), text = typeof b.text === 'string' ? b.text.slice(0, 24000) : '';
      const images = (Array.isArray(b.images) ? b.images : []).slice(0, 6).map(String).filter((u) => /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(u) && u.length < 3.6 * 1024 * 1024);
      if (text.trim().length < 6 && !images.length) return bad('沒有可讀的內容（請用 JPG／PNG／WebP 照片或 PDF）');
      const hour = new Date().toISOString().slice(0, 13), day = hour.slice(0, 10);
      if (!(await rate(env, 'imp-h:' + me, hour, 12)) || !(await rate(env, 'imp-d:' + me, day, 40)) || !(await rate(env, 'imp-all', day, 250))) return bad('今天匯入的次數用完了，明天再試或手動輸入', 429);
      const [t, its] = await Promise.all([env.DB.prepare('SELECT name, dest, start_date, end_date FROM trips WHERE id = ?').bind(tid).first(), env.DB.prepare('SELECT id, kind, date, lat, lon FROM items WHERE trip_id = ?').bind(tid).all()]);
      const ctx = { trip: t, items: its.results, today: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), note: typeof b.note === 'string' ? b.note.replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').replace(/"""/g, '"').trim().slice(0, 1500) : '', name: str(b.name, 80).replace(/[\u0000-\u001f"]/g, ' ') || '檔案', text: text.trim() || '', images: text.trim().length >= 20 ? [] : images };
      const NL = String.fromCharCode(10), { readable, writable } = new TransformStream(), w = writable.getWriter(), enc = new TextEncoder();
      const send = (o) => w.write(enc.encode(JSON.stringify(o) + NL)).catch(() => {});
      const ka = setInterval(() => { send({ t: 'ping' }); }, 4000);
      (async () => {
        try { await send({ t: 'status', text: '開始處理…' }); const r = await runExtract(env, ctx, { onStatus: (x) => { send({ t: 'status', text: x }); } }); await send({ t: 'done', ...r }); }
        catch (e) { console.log('extract error', e && e.message); await send({ t: 'error', error: '辨識服務暫時失敗，請稍後再試或手動輸入' }); }
        finally { clearInterval(ka); w.close().catch(() => {}); }
      })();
      return new Response(readable, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
    }
    if (sub === 'legmode' && m === 'PUT') {                    // the mode chosen for a suggested connector (mode = '' clears it back to the automatic guess)
      if (!canEdit(role)) return bad('forbidden', 403);
      const b = await req.json().catch(() => ({})), key = String(b.key || '');
      if (!/^[A-Za-z0-9:>_-]{1,60}$/.test(key)) return bad('bad key');
      if (!b.mode) await env.DB.prepare('DELETE FROM leg_modes WHERE trip_id = ? AND leg_key = ?').bind(tid, key).run();
      else if (MODES.includes(b.mode)) await env.DB.prepare('INSERT INTO leg_modes (trip_id, leg_key, mode) VALUES (?,?,?) ON CONFLICT(trip_id, leg_key) DO UPDATE SET mode = excluded.mode').bind(tid, key, b.mode).run();
      else return bad('bad mode');
      return json({ ok: true });
    }
    if (sub === 'cal-link' && m === 'GET') {          // v0.15: any member may subscribe (they can already see everything in the trip)
      let t = (await env.DB.prepare('SELECT cal_token FROM trips WHERE id = ?').bind(tid).first())?.cal_token;
      if (!t) { t = hex(16); await env.DB.prepare('UPDATE trips SET cal_token = ? WHERE id = ?').bind(t, tid).run(); }
      return json({ ok: true, url: url.origin + '/api/cal/' + t + '.ics' });
    }
    if (sub === 'route-link' && m === 'GET') {
      if (!canEdit(role)) return bad('forbidden', 403);
      let t = (await env.DB.prepare('SELECT route_token FROM trips WHERE id = ?').bind(tid).first())?.route_token;
      if (!t) { t = hex(16); await env.DB.prepare('UPDATE trips SET route_token = ? WHERE id = ?').bind(t, tid).run(); }
      return json({ ok: true, url: url.origin + '/api/route/' + t });
    }
    if (sub === 'files' && m === 'POST') {            // raw body = the file; ?name=…&note=… ; stored in R2 under trips/<trip>/<id>
      if (!canEdit(role)) return bad('forbidden', 403);
      if (!env.FILES) return bad('尚未設定檔案儲存', 503);
      const name = str(url.searchParams.get('name') || 'file', 120).replace(/[\\/\r\n\"]/g, '_'), mime = FILE_TYPES[(name.split('.').pop() || '').toLowerCase()];
      if (!mime) return bad('只能上傳 PDF、圖片（jpg／png／webp／gif／heic）、txt');
      const len = Number(req.headers.get('content-length') || 0); if (!len || len > MAX_FILE) return bad('檔案大小需在 25 MB 以內');
      const id = hex(8), key = 'trips/' + tid + '/' + id;
      await env.FILES.put(key, req.body, { httpMetadata: { contentType: mime } });
      const obj = await env.FILES.head(key); if (!obj || obj.size > MAX_FILE) { await env.FILES.delete(key); return bad('檔案大小需在 25 MB 以內'); }
      await env.DB.prepare('INSERT INTO files (id, trip_id, name, mime, size, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, tid, name, mime, obj.size, str(url.searchParams.get('note'), 200), me, Date.now()).run();
      return json({ ok: true, id });
    }
    if (sub === 'members' && m === 'POST') {
      if (role !== 'owner') return bad('forbidden', 403);
      const b = await req.json().catch(() => ({})), e = String(b.email || '').trim().toLowerCase(), r = ['editor', 'viewer'].includes(b.role) ? b.role : 'editor';
      if (!okEmail(e)) return bad('請輸入正確的 email');
      await env.DB.prepare('INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (?,?,?,?) ON CONFLICT(trip_id, email) DO UPDATE SET role = CASE WHEN trip_members.role = \'owner\' THEN \'owner\' ELSE excluded.role END').bind(tid, e, r, Date.now()).run();
      return json({ ok: true });
    }
    if ((mm = sub.match(/^members\/(.+)$/)) && m === 'DELETE') {
      if (role !== 'owner') return bad('forbidden', 403);
      const e = decodeURIComponent(mm[1]).toLowerCase(), t = await env.DB.prepare("SELECT role FROM trip_members WHERE trip_id = ? AND email = ?").bind(tid, e).first();
      if (t && t.role === 'owner') return bad('不能移除擁有者');
      await env.DB.prepare('DELETE FROM trip_members WHERE trip_id = ? AND email = ?').bind(tid, e).run(); return json({ ok: true });
    }
    return bad('not found', 404);
  }
  if ((mm = p.match(/^\/api\/files\/([a-f0-9]{16})$/))) {
    const f = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(mm[1]).first(); if (!f) return bad('not found', 404);
    const role = await roleOf(env, f.trip_id, me); if (!role) return bad('not found', 404);
    if (m === 'DELETE') { if (!canEdit(role)) return bad('forbidden', 403); await env.FILES.delete('trips/' + f.trip_id + '/' + f.id); await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(f.id).run(); return json({ ok: true }); }
    if (m === 'GET') {
      const o = await env.FILES.get('trips/' + f.trip_id + '/' + f.id); if (!o) return bad('not found', 404);
      const inline = !url.searchParams.get('dl') && (f.mime === 'application/pdf' || f.mime.startsWith('image/') || f.mime === 'text/plain');
      return new Response(o.body, { headers: { 'content-type': f.mime === 'text/plain' ? 'text/plain; charset=utf-8' : f.mime, 'content-length': String(o.size), 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff',
        'content-disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(f.name), ...(f.mime === 'application/pdf' ? {} : { 'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'" }) } });
    }
  }
  if ((mm = p.match(/^\/api\/calc\/([a-f0-9]{16})$/)) && m === 'DELETE') {
    const c = await env.DB.prepare('SELECT trip_id, created_by FROM calc_history WHERE id = ?').bind(mm[1]).first(); if (!c) return bad('not found', 404);
    const role = await roleOf(env, c.trip_id, me); if (!role) return bad('not found', 404);
    if (c.created_by !== me && role !== 'owner') return bad('只能刪除自己的紀錄', 403);
    await env.DB.prepare('DELETE FROM calc_history WHERE id = ?').bind(mm[1]).run(); return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/budget\/([a-f0-9]{16})$/)) && (m === 'PATCH' || m === 'DELETE')) {          // v0.38: edit / remove one budget line (an edited line becomes 'manual' and is never re-estimated)
    const ln = await env.DB.prepare('SELECT * FROM budget_lines WHERE id = ?').bind(mm[1]).first(); if (!ln) return bad('not found', 404);
    if (!canEdit(await roleOf(env, ln.trip_id, me))) return bad('forbidden', 403);
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM budget_lines WHERE id = ?').bind(ln.id).run(); return json({ ok: true }); }
    const b = await req.json().catch(() => ({})), amt = Number(b.amount); if (!(amt >= 0 && amt <= 1e8)) return bad('金額不正確');
    await env.DB.prepare("UPDATE budget_lines SET amount = ?, kind = 'manual', basis = '你自己改的', src = '', updated_at = ? WHERE id = ?").bind(Math.round(amt), Date.now(), ln.id).run(); return json({ ok: true });
  }
  // ---- v0.26: research one item on the web (blogger links, hotel exterior photo) and merge the verified result into it ----
  if ((mm = p.match(/^\/api\/items\/([a-f0-9]{16})\/enrich$/)) && m === 'POST') {
    const it = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(mm[1]).first(); if (!it) return bad('not found', 404);
    const role = await roleOf(env, it.trip_id, me); if (!canEdit(role)) return bad('forbidden', 403);
    if (!['hotel', 'spot', 'meal', 'event'].includes(it.kind)) return json({ ok: true, links: 0, image: false });
    if (!hasAskProvider(env)) return bad('尚未設定 AI 金鑰', 503);
    if (!(await rate(env, 'enr-h:' + me, Math.floor(Date.now() / 3600e3), 60))) return bad('整理太頻繁，請稍後再試', 429);
    const trip = await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(it.trip_id).first();
    let r; try { r = await researchItem(env, it, trip || {}); } catch (e) { console.log('enrich failed', String(e && e.message).slice(0, 200)); await env.DB.prepare('UPDATE items SET enriched_at = ? WHERE id = ?').bind(Date.now(), it.id).run(); return json({ ok: true, links: 0, image: false, failed: true }); }
    let old = []; try { old = JSON.parse(it.links || '[]'); } catch { /* ignore */ }
    const have = new Set(old.map((x) => x && x.u)), add = r.links.filter((x) => !have.has(x.u));
    const o = { enriched_at: Date.now() };
    if (add.length) o.links = cleanLinks([...old, ...add]);
    if (r.image && !it.image_id && !it.image_url) o.image_url = r.image;
    if (!it.image_id && !it.image_url && !o.image_url) {            // v0.36: "入住 X" / "午餐：Y" rows usually repeat another row of the same trip (the hotel / the restaurant): borrow its photo
      const norm = (s) => String(s || '').replace(/[（(].*?[）)]/g, ' ').replace(/^(入住|退房|午餐|晚餐|早餐|前往|抵達)[：:・\s]*/, '').replace(/\s+/g, '').toLowerCase();
      const mine = norm(it.title);
      if (mine.length >= 4) {
        const sib = (await env.DB.prepare("SELECT title, place, image_url, image_id FROM items WHERE trip_id = ? AND id != ? AND (image_url IS NOT NULL OR image_id IS NOT NULL)").bind(it.trip_id, it.id).all()).results
          .find((x) => [norm(x.title), norm(x.place)].some((n) => n.length >= 4 && (n.includes(mine) || mine.includes(n))));
        if (sib) { if (sib.image_url) o.image_url = sib.image_url; else o.image_id = sib.image_id; }
      }
    }
    const ks = Object.keys(o);
    await env.DB.prepare(`UPDATE items SET ${ks.map((k) => k + ' = ?').join(', ')} WHERE id = ?`).bind(...ks.map((k) => o[k]), it.id).run();
    return json({ ok: true, links: add.length, image: !!o.image_url });
  }
  // ---- single rows: the row's own trip decides the role ----
  if ((mm = p.match(/^\/api\/(items|expenses)\/([a-f0-9]{16})$/))) {
    const tbl = mm[1], id = mm[2];
    const row = await env.DB.prepare(`SELECT trip_id FROM ${tbl} WHERE id = ?`).bind(id).first(); if (!row) return bad('not found', 404);
    const role = await roleOf(env, row.trip_id, me); if (!canEdit(role)) return bad('forbidden', 403);
    if (m === 'DELETE') { await env.DB.prepare(`DELETE FROM ${tbl} WHERE id = ?`).bind(id).run(); return json({ ok: true }); }
    if (m === 'PATCH') {
      const b = await req.json().catch(() => ({})), o = tbl === 'items' ? cleanItem(b, true) : cleanExpense(b, true);
      if (o.title === '') return bad('請填標題'); if (tbl === 'expenses' && (o.amount === null || o.currency === '')) return bad('請填金額與幣別');
      o.updated_by = me; o.updated_at = Date.now(); const ks = Object.keys(o);
      await env.DB.prepare(`UPDATE ${tbl} SET ${ks.map((k) => k + ' = ?').join(', ')} WHERE id = ?`).bind(...ks.map((k) => o[k]), id).run(); return json({ ok: true });
    }
  }
  return bad('not found', 404);
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); } catch (e) { console.log('error', e && e.stack || e); return bad('伺服器錯誤，請稍後再試', 500); }
  },
};
