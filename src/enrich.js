// trip-app v0.26 2026-12-16 - after an import, research one hotel / spot / meal on the web: official + travel-blogger links (Taiwanese first, newer than 3 years)
// and, for a hotel, a high-resolution EXTERIOR photo.  Rules are the ones in scripts/ENRICH-MEDIA.md.  Every URL the model returns is opened here before it is kept.
import { callResponses } from './ask.js';

export const MIN_IMG_W = 1000;
export const MAX_WEB = 2, MAX_BLOG = 3;

export function imageSize(b) {          // {w,h} from the first bytes of a JPEG / PNG / GIF / WebP, or null
  if (!b || b.length < 24) return null;
  if (b[0] === 0x89 && b[1] === 0x50) return { w: (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19], h: (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23] };
  if (b[0] === 0x47 && b[1] === 0x49) return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      i += 2 + len;
    }
    return null;
  }
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) {            // RIFF....WEBP
    const t = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (t === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    if (t === 'VP8 ') return { w: (b[26] | (b[27] << 8)) & 0x3fff, h: (b[28] | (b[29] << 8)) & 0x3fff };
    if (t === 'VP8L') { const v = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] * 16777216); return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) }; }
  }
  return null;
}

const okUrl = (u) => typeof u === 'string' && /^https:\/\/[^\s"'<>]{4,490}$/i.test(u.trim()) && !/^https:\/\/(\d{1,3}\.){3}\d{1,3}[/:]/.test(u.trim()) && !/^https:\/\/(localhost|\[)/i.test(u.trim());

// model output -> candidate lists (no network): blogs older than 3 years or without a year are dropped, duplicates removed, caps applied
export function pickCandidates(j, year) {
  const seen = new Set(), web = [], blog = [];
  for (const x of Array.isArray(j && j.links) ? j.links : []) {
    if (!x || !okUrl(x.u)) continue; const u = x.u.trim(); if (seen.has(u)) continue; seen.add(u);
    const t = String(x.t || '').slice(0, 90).trim() || u, by = String(x.by || '').slice(0, 40).trim();
    if (x.k === 'blog') { const y = Number(x.year); if (!(y >= year - 3 && y <= year)) continue; blog.push({ t, u, k: 'blog', by: (by ? by + '（' + y + '）' : String(y)).slice(0, 40) }); }
    else web.push({ t, u, k: 'web', by });
  }
  blog.sort((a, b) => (/[一-鿿]/.test(b.t) ? 1 : 0) - (/[一-鿿]/.test(a.t) ? 1 : 0));          // Traditional-Chinese titles first (Taiwanese bloggers)
  return { web: web.slice(0, MAX_WEB + 1), blog: blog.slice(0, MAX_BLOG + 2), image: j && okUrl(j.image && j.image.url) ? j.image.url.trim() : null };
}

const UA = { 'user-agent': 'Mozilla/5.0 (compatible; trip-app link check)' };
export async function pageOk(fetchFn, u) {
  try { const r = await fetchFn(u, { redirect: 'follow', headers: UA, signal: AbortSignal.timeout(7000) }); try { await r.body?.cancel(); } catch { /* ignore */ } return r.status < 400; } catch { return false; }
}
async function imageOk(fetchFn, u) {
  try {
    const r = await fetchFn(u, { redirect: 'follow', headers: UA, signal: AbortSignal.timeout(9000) });
    if (!r.ok || !/^image\//i.test(r.headers.get('content-type') || '')) { try { await r.body?.cancel(); } catch { /* ignore */ } return false; }
    const rd = r.body.getReader(), parts = []; let n = 0;
    while (n < 262144) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; const buf = new Uint8Array(n); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; } const s = imageSize(buf); if (s) { try { await rd.cancel(); } catch { /* ignore */ } return s.w >= MIN_IMG_W; } }
    try { await rd.cancel(); } catch { /* ignore */ }
    return false;
  } catch { return false; }
}

export const KIND_NAME = { hotel: '飯店', spot: '景點', meal: '餐廳／餐食', event: '活動／行程' };
export function buildPrompt(item, trip, today) {
  const hotel = item.kind === 'hotel';
  return `今天是 ${today}。請用網路搜尋，替旅遊行程中的這個項目找參考資料。
項目類型：${KIND_NAME[item.kind] || item.kind}
名稱：${item.title}
${item.place && item.place !== item.title ? '地點：' + item.place + '\n' : ''}${item.address ? '地址：' + item.address + '\n' : ''}旅程目的地：${trip.dest || '（未填）'}

規則：
1. links：官方網站或觀光協會頁面 1–2 個（k:"web"），再加台灣部落客的繁體中文遊記／開箱 2–3 篇（k:"blog"；痞客邦、方格子、個人部落格優先）。部落客文章必須是 ${today.slice(0, 4) - 3} 年以後發表的，year 填文章發表年份（找不到發表日期就不要放）。
2. 只放你實際開啟看過、確定存在且內容就是這個項目的網址，絕對不要編造或猜網址；找不到就少放，不要湊數。
3. image：一張能代表這個項目的照片網址，直接指向圖檔（.jpg/.png/.webp），寬度至少 1200px，優先官方網站或維基共享資源（Wikimedia Commons，自由授權）。${hotel ? '飯店優先用「建築外觀」（從外面看到的整棟建築）；真的找不到外觀，才用官方網站的大廳或客房照。' : '景點／餐廳用實景或招牌菜；活動（如潛水、體驗行程）用該活動或地點的實景。'}真的找不到才設 null，不要編造網址。
只輸出 JSON，不要其他文字：{"links":[{"t":"標題","u":"https://…","k":"web|blog","by":"網站或作者名","year":2025}],"image":{"url":"https://…"}}`;
}

function textOf(res) { let s = ''; for (const o of res.output || []) if (o.type === 'message') for (const c of o.content || []) if (c.text) s += c.text; return s; }
export function parseJson(t) {
  const m = String(t || '').match(/\{[\s\S]*\}/); if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// -> { links: [...verified], image: url|null, model }
export async function researchItem(env, item, trip, deps = {}) {
  const today = deps.today || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), year = Number(today.slice(0, 4));
  const call = deps.callModel || ((b, ms) => callResponses(env, b, ms)), fetchFn = deps.fetch || fetch;
  const body = { model: env.ENRICH_MODEL || env.ASK_MODEL || 'gpt-4.1', input: buildPrompt(item, trip, today), tools: [{ type: 'web_search', search_context_size: 'medium' }], tool_choice: 'auto', store: false, max_output_tokens: 1800, temperature: 0.2 };
  const res = await call(body, 55000);
  const cand = pickCandidates(parseJson(textOf(res)), year);
  const [wOk, bOk] = await Promise.all([Promise.all(cand.web.map((x) => pageOk(fetchFn, x.u))), Promise.all(cand.blog.map((x) => pageOk(fetchFn, x.u)))]);
  const links = [...cand.web.filter((_, i) => wOk[i]).slice(0, MAX_WEB), ...cand.blog.filter((_, i) => bOk[i]).slice(0, MAX_BLOG)];
  const image = cand.image && (await imageOk(fetchFn, cand.image)) ? cand.image : null;
  return { links, image, model: res.model || body.model };
}
