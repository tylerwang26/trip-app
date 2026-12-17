// trip-app v0.38 2026-12-16 - trip budget.
//  * a cost the person already gave (items.cost) is used as it is;
//  * an item without a cost gets an estimate: agency / booking-site price for that date and place when the web search finds one, else a typical mid-to-upper local price;
//  * every day without a stated meal / city-transport cost gets one line each, priced at a reasonable local level or above and anchored on the person's own past trips when there are any.
import { callResponses } from './ask.js';
import { pageOk } from './enrich.js';

export const BUDGET_CAT = { flight: '機票', hotel: '住宿', transport: '交通', meal: '餐飲', spot: '門票', event: '門票' };
export const MAX_AMOUNT = 1e8;

export function nightsOf(it) {
  if (!it.date || !it.end_date) return 1;
  const n = Math.round((Date.parse(it.end_date) - Date.parse(it.date)) / 864e5);
  return n >= 1 && n <= 60 ? n : 1;
}
export function tripDays(trip, items) {
  const set = new Set();
  if (trip.start_date && trip.end_date) for (let t = Date.parse(trip.start_date), i = 0; t <= Date.parse(trip.end_date) && i < 60; t += 864e5, i++) set.add(new Date(t).toISOString().slice(0, 10));
  for (const it of items) if (it.date && it.kind !== 'doc' && it.kind !== 'todo') set.add(it.date);
  return [...set].sort();
}
// which items still need an estimate: not doc / todo, no cost of their own, not a checkout echo
const ECHO = /^(入住|退房|抵達|前往|返回|回程|出發|集合|自由活動|休息)/;      // "入住 X" repeats the hotel row; the others are movements / free time, not something to buy
export function itemsNeedingEstimate(items) {
  return items.filter((i) => BUDGET_CAT[i.kind] && i.kind !== 'meal' && (i.cost == null || i.cost === 0) && !(i.kind === 'event' && ECHO.test(String(i.title || '').trim())) && !isDiveItem(i));          // meals are priced per day (see daysNeedingLines); dive items have their own estimator
}
// which (day, category) pairs still need a day-level line: no item of that category on that day carries a cost
export function daysNeedingLines(trip, items) {
  const have = new Set(items.filter((i) => i.cost > 0 && i.date).map((i) => i.date + '|' + BUDGET_CAT[i.kind]));
  const out = [];
  for (const day of tripDays(trip, items)) {
    const need = [];
    if (!have.has(day + '|餐飲')) need.push('餐飲');
    if (!have.has(day + '|交通')) need.push('交通');
    if (need.length) out.push({ day, need, known: items.filter((i) => i.date === day && i.kind === 'meal').map((i) => i.title), separate: items.filter((i) => i.date === day && i.kind === 'transport').map((i) => i.title) });
  }
  return out;
}

// the person's own past trips -> average spend per person per day (in their home currency) for each category
export async function pastHabits(env, me, tid) {
  const trips = (await env.DB.prepare('SELECT t.id, t.currency, t.fx, t.start_date, t.end_date, t.travelers FROM trips t JOIN trip_members tm ON tm.trip_id = t.id WHERE tm.email = ? AND t.id != ?').bind(me, tid).all()).results;
  const sums = {}; let n = 0, cur = '';
  for (const t of trips) {
    if (!t.start_date || !t.end_date) continue;
    const days = Math.round((Date.parse(t.end_date) - Date.parse(t.start_date)) / 864e5) + 1; if (!(days >= 1 && days <= 60)) continue;
    let fx = {}; try { fx = JSON.parse(t.fx || '{}'); } catch { /* ignore */ }
    const ex = (await env.DB.prepare('SELECT category, amount, currency FROM expenses WHERE trip_id = ?').bind(t.id).all()).results; if (ex.length < 3) continue;
    const per = {}; for (const e of ex) { const r = e.currency === t.currency ? 1 : fx[e.currency]; if (r) per[e.category] = (per[e.category] || 0) + e.amount * r; }
    n++; cur = cur || t.currency;
    for (const [c, v] of Object.entries(per)) (sums[c] = sums[c] || []).push(v / days / Math.max(1, t.travelers || 1));
  }
  const avg = {}; for (const [c, a] of Object.entries(sums)) avg[c] = Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  return { trips: n, currency: cur, perPersonPerDay: avg };
}

const LEVEL = '價格水準：用當地「合理偏上」的中高價位（不是最便宜、也不是奢華），要讓旅客不用委屈自己。';
export function dayPrompt(trip, rows, habit, today) {
  const hab = habit && habit.trips ? `使用者過去 ${habit.trips} 趟旅行的平均花費（每人每天，${habit.currency}）：餐飲 ${habit.perPersonPerDay['餐飲'] ?? '無資料'}、交通 ${habit.perPersonPerDay['交通'] ?? '無資料'}。有資料時以此為基準（可依目的地物價高低調整，basis 要寫「依過去旅程」），沒有資料才用當地行情。` : '沒有過去旅程資料，請用當地行情。';
  return `今天是 ${today}。替旅遊行程估每天的「餐飲」和「市區交通」費用。
旅程：${trip.name}｜目的地：${trip.dest || '未填'}｜人數：${trip.travelers} 人｜主要幣別：${trip.currency}
${hab}
${LEVEL}
${curRule(trip)}
金額寫「每人」的當天金額（人數由程式乘，你不要乘）；餐飲含早午晚三餐與點心（行程裡已指定的餐廳要對上），交通是當天的電車、地鐵、公車、計程車等市區移動。可以用網路搜尋確認當地物價。
各天需要估的項目（known 是那天行程已經寫的餐食，估價要對上它；separate 是那天已另外單獨計價的交通（機票、特急、專車等），交通估價「不要」再算它們，只算其餘零碎的市區移動）：
${JSON.stringify(rows.map((r) => ({ day: r.day, need: r.need, known: r.known, separate: r.separate })))}
只輸出 JSON：{"currency":"JPY","days":[{"day":"YYYY-MM-DD","餐飲":{"per_person":數字,"basis":"一句話依據"},"交通":{"per_person":數字,"basis":"…"}}]}（currency 用目的地當地幣別；沒要求的類別不要寫）`;
}
export function itemPrompt(trip, items, today) {
  const list = items.map((i) => ({ id: i.id, 類型: BUDGET_CAT[i.kind], 名稱: i.title, 地點: i.place || '', 地址: i.address || '', 日期: i.date || '', 結束日: i.end_date || '', 時間: i.time || '', 晚數: i.kind === 'hotel' ? nightsOf(i) : undefined }));
  return `今天是 ${today}。替旅遊行程的每個項目估費用，日期、地點、時間要對上（價格會隨日期變動）。
旅程：${trip.name}｜目的地：${trip.dest || '未填'}｜人數：${trip.travelers} 人｜主要幣別：${trip.currency}
作法：
1. 先用網路搜尋旅行社或訂房／票務網站的實際報價（Trip.com、Booking、Agoda、Klook、KKday、雄獅、可樂旅遊、航空公司官網、景點官網），挑符合那個日期與地點的價格，kind 填 "agency" 並把網址放 src；
2. 找不到才用當地合理行情，kind 填 "typical"，src 留空字串。
3. ${LEVEL}
3b. ${curRule(trip)}
4. 只回「單價」，不要自己乘人數或晚數（程式會乘）：飯店 = 每房每晚價；機票、交通、門票、活動 = 每人單價（單程就是單程價）。
5. 幣別用你找到的報價幣別，找不到用目的地當地幣別。basis 用一句話寫依據（例如「Trip.com 1/14 標準雙人房每晚 ¥38,000」）。src 必須是你實際看過的報價頁完整網址（https://…），不要留空；真的沒有網址才留空並把 kind 設 typical。
項目：
${JSON.stringify(list)}
只輸出 JSON：{"items":[{"id":"…","unit_price":數字,"currency":"JPY","basis":"…","src":"https://…","kind":"agency|typical"}]}（每個 id 都要有；真的無法估就省略該項）`;
}

function textOf(res) { let s = ''; for (const o of res.output || []) if (o.type === 'message') for (const c of o.content || []) if (c.text) s += c.text; return s; }
function parse(t) { const m = String(t || '').match(/\{[\s\S]*\}/); if (!m) return null; try { return JSON.parse(m[0]); } catch { return null; } }
const okAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_AMOUNT;
const cur3 = (c, dflt) => (/^[A-Za-z]{3}$/.test(String(c || '')) ? String(c).toUpperCase() : dflt);
// only the trip's own currency and currencies that already have a rate on the trip are allowed (a USD quote for a Japan trip must be converted by the model, never shown as USD)
export function allowedCurrencies(trip) { let fx = {}; try { fx = JSON.parse(trip.fx || '{}'); } catch { /* ignore */ } return [trip.currency || 'TWD', ...Object.keys(fx).filter((k) => fx[k] > 0)]; }
const curRule = (trip) => `幣別限制：currency 只能是 ${allowedCurrencies(trip).join(' 或 ')} 其中之一。報價是別的幣別（例如美元）時，請你用當日匯率換算成上述幣別再回，basis 註明原報價與匯率。`;

// model JSON -> clean day lines [{day, cat, amount, currency, basis, kind}]
export function cleanDayLines(j, rows, dflt, travelers = 1) {
  const want = new Map(rows.map((r) => [r.day, new Set(r.need)])), out = [], cur = cur3(j && j.currency, dflt);
  for (const d of Array.isArray(j && j.days) ? j.days : []) {
    const need = want.get(d && d.day); if (!need) continue;
    for (const cat of need) { const x = d[cat], pp = Number(x && (x.per_person ?? x.amount)); if (x && okAmount(pp)) out.push({ day: d.day, cat, amount: Math.round(pp * Math.max(1, travelers)), currency: cur, basis: String(x.basis || '').slice(0, 160), kind: /過去旅程|習慣/.test(String(x.basis || '')) ? 'habit' : 'typical' }); }
  }
  return out;
}
export function cleanItemLines(j, items, dflt, travelers = 1) {
  const byId = new Map(items.map((i) => [i.id, i])), out = [];
  for (const x of Array.isArray(j && j.items) ? j.items : []) {
    const it = byId.get(x && x.id), unit = Number(x && (x.unit_price ?? x.amount)); if (!it || !okAmount(unit)) continue; byId.delete(it.id);
    const mult = it.kind === 'hotel' ? nightsOf(it) * Math.ceil(Math.max(1, travelers) / 2) : Math.max(1, travelers), per = it.kind === 'hotel' ? '每房每晚' : '每人';
    const src = typeof x.src === 'string' && /^https:\/\/[^\s"'<>]{4,290}$/i.test(x.src.trim()) ? x.src.trim() : '';
    out.push({ item_id: it.id, day: it.date || null, cat: BUDGET_CAT[it.kind], label: it.title, amount: Math.round(unit * mult), currency: cur3(x.currency, dflt), basis: (String(x.basis || '') + '（' + per + ' ' + Math.round(unit).toLocaleString('en-US') + ' × ' + (it.kind === 'hotel' ? nightsOf(it) + ' 晚 × ' + Math.ceil(Math.max(1, travelers) / 2) + ' 房' : mult + ' 人') + '）').slice(0, 200), src, kind: x.kind === 'agency' && src ? 'agency' : 'typical' });
  }
  return out;
}

export async function estimateDays(env, trip, rows, habit, deps = {}) {
  const today = deps.today || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), call = deps.callModel || ((b, ms) => callResponses(env, b, ms));
  const body = { model: env.BUDGET_MODEL || env.ASK_MODEL || 'gpt-4.1', input: dayPrompt(trip, rows, habit, today), tools: [{ type: 'web_search', search_context_size: 'low' }], tool_choice: 'auto', store: false, max_output_tokens: 3000, temperature: 0.2 };
  const ok = new Set(allowedCurrencies(trip));
  return cleanDayLines(parse(textOf(await call(body, 55000))), rows, trip.currency || 'TWD', trip.travelers).filter((l) => ok.has(l.currency));
}
export async function estimateItems(env, trip, items, deps = {}) {
  const today = deps.today || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), call = deps.callModel || ((b, ms) => callResponses(env, b, ms)), fetchFn = deps.fetch || fetch;
  const body = { model: env.BUDGET_MODEL || env.ASK_MODEL || 'gpt-4.1', input: itemPrompt(trip, items, today), tools: [{ type: 'web_search', search_context_size: 'medium' }], tool_choice: 'auto', store: false, max_output_tokens: 3000, temperature: 0.2 };
  const okC = new Set(allowedCurrencies(trip)), lines = cleanItemLines(parse(textOf(await call(body, 55000))), items, trip.currency || 'TWD', trip.travelers).filter((l) => okC.has(l.currency));
  const oks = await Promise.all(lines.map((l) => (l.src ? pageOk(fetchFn, l.src) : Promise.resolve(true))));
  return lines.map((l, i) => (oks[i] ? l : { ...l, src: '', kind: 'typical', basis: (l.basis + '（報價頁面打不開，僅供參考）').slice(0, 160) }));
}

/* ---------- v0.39 2026-12-16: dive trips ----------
   A dive item is priced from its parts, every part with a source that was opened and checked:
   規費 (local environment / park / entry fees), 潛水費 (4 tanks a day, median per-tank price of several shops), 出船費 (boat), 導潛小費 (guide tip custom).
   The price quoted in the source must appear in the page; otherwise the line is kept as an estimate and says so. */
export const TANKS_PER_DAY = 4;
export const isDiveItem = (it) => (it.kind === 'event' || it.kind === 'spot') && /潛水|diving|scuba|\bdive\b/i.test(String(it.title || '')) && !/浮潛|snorkel/i.test(String(it.title || ''));
export function diveDays(it) {          // arrival and departure days are not dive days (no flying within 18 h of a dive): nights - 1, at least 1; "潛 N 天" / "N days" in the note or title wins
  const m = /(\d+)\s*(天|日|days?)\s*(潛|dive|diving)|潛(水)?\s*(\d+)\s*(天|日)/i.exec(String(it.title || '') + ' ' + String(it.note || ''));
  const n = m ? Number(m[1] || m[5]) : 0; if (n >= 1 && n <= 14) return n;
  return Math.max(1, nightsOf(it) - 1);
}
export function median(a) { const s = a.filter((x) => x > 0).sort((x, y) => x - y); if (!s.length) return null; const k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; }

export function divePrompt(trip, it, days, part, today) {
  const where = [it.place, it.address, trip.dest].filter(Boolean).join('／') || it.title;
  const common = `今天是 ${today}。這是一趟潛水旅行的費用調查，地點：${where}（項目：${it.title}，${it.date || ''}～${it.end_date || ''}，潛水 ${days} 天，每天 ${TANKS_PER_DAY} 支氣瓶，${trip.travelers} 位潛水員）。
硬性規則：
1. 每一項都必須附「你實際用網路搜尋打開看過」的來源網址 src，以及頁面上含價格的原句 quote（逐字複製，包含數字）。程式會打開 src 檢查價格數字是否真的在頁面上，對不上就不採用。
2. 不要編造網址、不要憑印象填價格。找不到可信來源就把那一項的 unit 設為 null 並在 note 寫「找不到可信來源」，寧可空白也不要猜。
3. 只回「單價」，人數、天數、氣瓶數由程式乘，不要自己乘。
4. ${curRule(trip)}`;
  if (part === 'official') return `${common}
請找三類費用（時效：${today.slice(0, 4)} 年以後的公告；舊於 2 年的公告要在 basis 註明年份）：
A. 規費：當地要繳的（先找該島／該村的官方公告頁，例如村公所 vill.*.okinawa.jp、町公所、縣政府；src 必須是那個官方頁，不是部落格或旅行社）環境協力金／入島稅／海洋公園或國家公園入域費／潛水登記費等，優先找村公所、町公所、縣政府、環境省、觀光協會的官方公告。per 填 "person_trip"（每人一趟）、"person_day"（每人每天）或 "person_entry"（每人每次進入）。
B. 出船費：潛店另外收的船費或包船費（很多潛店價目表把「船潛」「出船費」分開列）。per 填 "person_day" 或 "group_day"（整團每天）。若價目表已含船費就 unit 設 0 並說明。
C. 導潛小費：日本／當地潛水業界的給小費慣例，找潛店 FAQ 或可信的潛水媒體；若慣例是不用給小費，unit 設 0 並引用該句。per 填 "person_day" 或 "person_trip"。
只輸出 JSON：{"fees":[{"label":"…","currency":"JPY","unit":數字或null,"per":"person_trip","quote":"…","src":"https://…","basis":"…（含公告年份）","note":""}],"boat":[同格式],"tip":[同格式]}`;
  return `${common}
請找該地區至少 3 家有公開價目表的潛店（官網），把價目表上「船潛每天 N 支氣瓶」的各檔價格都記下（常見 2、3 支，有些有 4 支）。價格只取含導潛、不含器材租借的一般價（${it.date ? it.date.slice(0, 7) : '出發月份'} 的季節加價若有就加進去）。boat_included 填價格是否已含船費（乘船料）；價目表另列船費就填 false，並把船費寫在 boat_fee。
只輸出 JSON：{"shops":[{"shop":"店名","currency":"JPY","tiers":[{"tanks":2,"price":數字},{"tanks":3,"price":數字}],"boat_included":true,"boat_fee":數字或null,"quote":"逐字複製價目表上含這些價格的原句","src":"https://…"}]}`;
}

const PERS = { person_trip: '每人一趟', person_day: '每人每天', person_entry: '每人每次', group_day: '整團每天' };
async function pageHasText(fetchFn, src, quote) {
  const q = String(quote || '').replace(/\s+/g, '').slice(0, 14); if (q.length < 6) return false;
  try { const r = await fetchFn(src, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; trip-app source check)' }, signal: AbortSignal.timeout(9000) }); if (!r.ok) return false; return (await r.text()).slice(0, 600000).replace(/<[^>]+>/g, '').replace(/\s+/g, '').includes(q); } catch { return false; }
}
async function pageHasNumber(fetchFn, src, n) {
  try {
    const r = await fetchFn(src, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; trip-app source check)' }, signal: AbortSignal.timeout(9000) });
    if (!r.ok) return false;
    const txt = (await r.text()).slice(0, 600000).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248)).replace(/(\d)[,，](?=\d{3})/g, '$1');
    return new RegExp('(^|[^0-9])' + String(Math.round(n)) + '([^0-9]|$)').test(txt);
  } catch { return false; }
}
const okUrl3 = (u) => typeof u === 'string' && /^https:\/\/[^\s"'<>]{4,290}$/i.test(u.trim());

// -> [{cat:'潛水', label, amount, currency, basis, src, kind: 'source'|'typical'}]   (amount for the whole group and all dive days)
export async function estimateDive(env, trip, it, deps = {}) {
  const today = deps.today || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), call = deps.callModel || ((b, ms) => callResponses(env, b, ms)), fetchFn = deps.fetch || fetch;
  const days = diveDays(it), P = Math.max(1, trip.travelers || 1), cur = trip.currency || 'TWD', lines = [];
  const ask = async (part) => {
    const body = { model: env.BUDGET_MODEL || env.ASK_MODEL || 'gpt-4.1', input: divePrompt(trip, it, days, part, today), tools: [{ type: 'web_search', search_context_size: 'high' }], tool_choice: 'auto', store: false, max_output_tokens: 3500, temperature: 0.1 };
    try { return parse(textOf(await call(body, 85000))); } catch (e) { return null; }
  };
  const [off, shop] = await Promise.all([ask('official'), ask('shops')]);
  const add = async (group, entries) => {
    for (const x of entries) {
      if (!x) continue; const unit = Number(x.unit); const src = okUrl3(x.src) ? x.src.trim() : '';
      if (x.unit === null || x.unit === undefined || !Number.isFinite(unit) || unit < 0 || unit > MAX_AMOUNT) { lines.push({ cat: '潛水', label: group + '：' + String(x.label || '').slice(0, 40), amount: 0, currency: cur3(x.currency, cur), basis: ('找不到可信來源，沒有計入。' + String(x.note || '')).slice(0, 190), src: '', kind: 'typical' }); continue; }
      const per = PERS[x.per] ? x.per : 'person_day', mult = per === 'person_trip' || per === 'person_entry' ? P : per === 'group_day' ? days : P * days;
      const ok = !src ? false : unit === 0 ? await pageHasText(fetchFn, src, x.quote) : await pageHasNumber(fetchFn, src, unit);
      lines.push({ cat: '潛水', label: group + '：' + String(x.label || '').slice(0, 40), amount: Math.round(unit * mult), currency: cur3(x.currency, cur), basis: (String(x.basis || '') + '（' + PERS[per] + ' ' + Math.round(unit).toLocaleString('en-US') + ' × ' + (per === 'group_day' ? days + ' 天' : per === 'person_day' ? P + ' 人 × ' + days + ' 天' : P + ' 人') + (ok ? '' : '；來源頁面沒有核對到這個數字，僅供參考') + '）').slice(0, 220), src: ok ? src : '', kind: ok ? 'source' : 'typical' });
    }
  };
  if (off) { await add('規費', Array.isArray(off.fees) ? off.fees.slice(0, 4) : []); await add('出船費', Array.isArray(off.boat) ? off.boat.slice(0, 2) : []); await add('導潛小費', Array.isArray(off.tip) ? off.tip.slice(0, 1) : []); }
  const noShop = { cat: '潛水', label: '潛水費', amount: 0, currency: cur, basis: '找不到可核對的潛店價目表，沒有計入；請自己填金額。', src: '', kind: 'typical' };
  if (shop && Array.isArray(shop.shops)) {
    const ok = [];
    for (const s of shop.shops.slice(0, 5)) {
      const src = okUrl3(s && s.src) ? s.src.trim() : ''; if (!src) continue;
      const tiers = (Array.isArray(s.tiers) ? s.tiers : []).map((x) => ({ tanks: Number(x && x.tanks), price: Number(x && x.price) })).filter((x) => x.tanks >= 1 && x.tanks <= 6 && x.price > 0 && x.price <= MAX_AMOUNT).sort((x, y) => x.tanks - y.tanks);
      const good = []; for (const t of tiers) if (await pageHasNumber(fetchFn, src, t.price)) good.push(t);
      if (!good.length) continue;
      // price for TANKS_PER_DAY tanks: exact tier, else extend the last two tiers' marginal price, else scale the single tier (a lower bound if it includes the boat)
      let price, how; const hit = good.find((t) => t.tanks === TANKS_PER_DAY);
      if (hit) { price = hit.price; how = '價目表有 4 支'; }
      else if (good.length >= 2) { const lo = good[good.length - 2], hi = good[good.length - 1], marg = (hi.price - lo.price) / (hi.tanks - lo.tanks); price = hi.price + marg * (TANKS_PER_DAY - hi.tanks); how = `由 ${lo.tanks}→${hi.tanks} 支每多一支加 ${Math.round(marg).toLocaleString('en-US')} 推算`; }
      else { price = good[0].price / good[0].tanks * TANKS_PER_DAY; how = `只有 ${good[0].tanks} 支價，按比例換算（含固定費用時會偏高）`; }
      const boatFee = s.boat_included === false && Number(s.boat_fee) > 0 ? Number(s.boat_fee) : 0;
      ok.push({ shop: String(s.shop || '').slice(0, 24), price: price + boatFee, how, currency: cur3(s.currency, cur), src });
    }
    if (ok.length) {
      const m = median(ok.map((x) => x.price)), pick = ok.reduce((a, b) => (Math.abs(b.price - m) < Math.abs(a.price - m) ? b : a));
      lines.push({ cat: '潛水', label: `潛水費 ${TANKS_PER_DAY} 支氣瓶／天（含導潛、船費）`, amount: Math.round(m * days * P), currency: pick.currency, basis: `查到 ${ok.length} 家${ok.length < 3 ? '（不足 3 家，僅供參考）' : ''}：${ok.map((x) => x.shop + ' 每天 ' + Math.round(x.price).toLocaleString('en-US')).join('、')}；取中位數 ${Math.round(m).toLocaleString('en-US')} × ${days} 天 × ${P} 人（${pick.shop}：${pick.how}；不含器材租借）`.slice(0, 220), src: pick.src, kind: 'source' });
    } else lines.push(noShop);
  } else lines.push(noShop);
  const okD = new Set(allowedCurrencies(trip));
  return lines.filter((l) => okD.has(l.currency) || l.amount === 0).map((l) => ({ ...l, item_id: it.id, day: it.date || null }));
}
