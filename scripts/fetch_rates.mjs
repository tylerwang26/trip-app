// fetch_rates.mjs - trip-app v0.18 (2026-12-15): + ctbc / hncb / cathay / fubon / mega (v0.17: bot, esun)
// Collects the posted exchange rates of Taiwanese banks with a real (headless) Chrome - the bank sites answer scripts with a bot challenge - and
// pushes them to the trip app (POST /api/rates/push, authenticated with the RATES_TOKEN secret of the Worker).
//   usage:  node scripts/fetch_rates.mjs [--dry]        (--dry = print what was parsed, push nothing)
//   needs:  RATES_TOKEN (env or scripts/.rates_token), optional RATES_URL (default https://trip-app.tyler26.workers.dev), Chrome on this PC
// Add a bank: write a parser below (return { CUR: { cash_buy, cash_sell, spot_buy, spot_sell, app_sell } }, TWD per 1 unit) and add its id to BANKS in src/worker.js.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME_EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const dry = process.argv.includes('--dry');
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const token = process.env.RATES_TOKEN || (fs.existsSync(path.join(here, '.rates_token')) ? fs.readFileSync(path.join(here, '.rates_token'), 'utf8').trim() : '');
const base = process.env.RATES_URL || 'https://trip-app.tyler26.workers.dev';

function dom(url, budget = 15000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-'));
  try {
    const r = spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${dir}`, `--virtual-time-budget=${budget}`, '--dump-dom', url],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    return r.stdout || '';
  } finally { setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* chrome may still hold files */ } }, 3000); }
}
const num = (s) => { const n = parseFloat(String(s || '').replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// 臺灣銀行 https://rate.bot.com.tw/xrt : one <tr> per currency, cells carry data-table="本行現金買入" ...
function parseBot(html) {
  const out = {};
  for (const row of html.split(/<tr[\s>]/).slice(1)) {
    const code = /\(([A-Z]{3})\)/.exec(row); if (!code) continue;
    const cell = (name) => { const m = new RegExp('data-table="' + name + '"[^>]*>([\\s\\S]*?)</td>').exec(row); return m ? num(text(m[1])) : null; };
    const v = { cash_buy: cell('本行現金買入'), cash_sell: cell('本行現金賣出'), spot_buy: cell('本行即期買入'), spot_sell: cell('本行即期賣出') };
    if (Object.values(v).some((x) => x)) out[code[1]] = v;
  }
  return out;
}
// 玉山銀行: the page carries schema.org ExchangeRateSpecification entries ("日圓 現金匯率 銀行賣出" ...)
function parseEsun(html) {
  const out = {}, re = /"name":"([^"]+?) (現金匯率|即期匯率|網銀\/App優惠) 銀行(買入|賣出)"[^{}]*?"currency":"([A-Z]{3})","currentExchangeRate":\{[^{}]*?"price":"([\d.]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const [, , kind, side, cur, price] = m, o = (out[cur] ||= {}), n = num(price);
    if (kind === '現金匯率') o[side === '買入' ? 'cash_buy' : 'cash_sell'] = n;
    else if (kind === '即期匯率') o[side === '買入' ? 'spot_buy' : 'spot_sell'] = n;
    else if (side === '賣出') o.app_sell = n;
  }
  return out;
}

// 中國信託 (Angular page, needs a long virtual-time budget): first <table> has 現金買匯/現金賣匯/即期買匯/即期賣匯 per "美元 USD" row (the other tables are cross rates)
function parseCtbc(html) {
  const out = {}, tb = /<table[\s\S]*?<\/table>/.exec(html); if (!tb) return out;
  for (const row of tb[0].split(/<tr[\s>]/).slice(1)) {
    const cell = (name) => { const m = new RegExp('data-title="' + name + '"[^>]*>([\\s\\S]*?)</td>').exec(row); return m ? num(text(m[1])) : null; };
    const c =/([A-Z]{3})/.exec(text((/data-title="幣別"[^>]*>([\s\S]*?)<\/td>/.exec(row) || [])[1] || '')); if (!c) continue;
    const v = { cash_buy: cell('現金買匯'), cash_sell: cell('現金賣匯'), spot_buy: cell('即期買匯'), spot_sell: cell('即期賣匯') };
    if (Object.values(v).some((x) => x)) out[c[1]] = v;
  }
  return out;
}
// 華南銀行: the home page itself reads the public JSON /hncb/rest/exRate/all (spot rows have TYPE "", cash rows are "XXX (CASH)"); Chrome shows the JSON as text
function parseHncb(html) {
  const out = {}, t = html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&'), a = t.indexOf('['), b = t.lastIndexOf(']');
  let arr = []; try { arr = JSON.parse(t.slice(a, b + 1)); } catch { return out; }
  for (const x of arr) {
    if (x.TYPE) continue;
    const m = /^([A-Z]{3})( \(CASH\))?$/.exec(x.DESC_ENG || ''); if (!m) continue;
    const o = (out[m[1]] ||= {}), k = m[2] ? 'cash' : 'spot';
    o[k + '_buy'] = num(x.BUY_AMT_BOARD); o[k + '_sell'] = num(x.SELL_AMT_BOARD);
  }
  return out;
}
// 國泰世華: one .currency card per currency (flag/XXX.svg), rows 即期匯率 / 數位通路優惠匯率 / 現鈔匯率 each with 銀行買進 + 銀行賣出
function parseCathay(html) {
  const out = {};
  for (const card of html.split('cubre-o-table__item currency').slice(1)) {
    const c = /flag\/([A-Z]{3})\.svg/.exec(card); if (!c) continue;
    const o = (out[c[1]] ||= {});
    for (const row of card.split(/<tr[\s>]/).slice(1)) {
      const t = text(row), m = /^(即期匯率|數位通路優惠匯率|現鈔匯率)\s+(\S+)\s+(\S+)/.exec(t); if (!m) continue;
      const buy = num(m[2]), sell = num(m[3]);
      if (m[1] === '即期匯率') { o.spot_buy = buy; o.spot_sell = sell; } else if (m[1] === '現鈔匯率') { o.cash_buy = buy; o.cash_sell = sell; } else o.app_sell = sell;
    }
  }
  return out;
}
// 台北富邦銀行: exchange_rate_tw.htm lists a 即期 table then a 現鈔 table ("日圓 JPY 0.2032 0.2068", unavailable = ---)
function parseFubon(html) {
  const out = {}, t = text(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ''));
  const parts = t.split('單位：臺幣(元)').slice(1, 3);
  parts.forEach((p, i) => {
    const k = i === 0 ? 'spot' : 'cash', re = /([^\s\d]+) ([A-Z]{3}) ([\d.]+|---) ([\d.]+|---)/g; let m;
    while ((m = re.exec(p))) { const o = (out[m[2]] ||= {}); o[k + '_buy'] = num(m[3]); o[k + '_sell'] = num(m[4]); }
  });
  return out;
}
// 兆豐銀行: table rows "日圓 JPY 0.2031 0.2072 0.1959 0.2086" = 即期買入 即期賣出 現金買入 現金賣出 ("-" = none)
function parseMega(html) {
  const out = {};
  for (const row of html.split(/<tr[\s>]/).slice(1)) {
    const m = /([A-Z]{3})\s+((?:[\d.]+|-)\s+(?:[\d.]+|-)\s+(?:[\d.]+|-)\s+(?:[\d.]+|-))\s*$/.exec(text(row)); if (!m) continue;
    const [sb, ss, cb, cs] = m[2].split(/\s+/).map(num);
    out[m[1]] = { spot_buy: sb, spot_sell: ss, cash_buy: cb, cash_sell: cs };
  }
  return out;
}

const SOURCES = [
  { id: 'bot', url: 'https://rate.bot.com.tw/xrt?Lang=zh-TW', parse: parseBot, budget: 45000 },
  { id: 'esun', url: 'https://www.esunbank.com/zh-tw/personal/deposit/rate/forex/foreign-exchange-rates', parse: parseEsun },
  { id: 'ctbc', url: 'https://www.ctbcbank.com/content/twrbo/zh_tw/dep_index/dep_ratequery/dep_foreign_rates.html', parse: parseCtbc, budget: 45000 },
  { id: 'hncb', url: 'https://www.hncb.com.tw/hncb/rest/exRate/all', parse: parseHncb },
  { id: 'cathay', url: 'https://www.cathaybk.com.tw/cathaybk/personal/product/deposit/currency-billboard/', parse: parseCathay },
  { id: 'fubon', url: 'https://www.fubon.com/banking/personal/deposit/exchange_rate/exchange_rate_tw.htm', parse: parseFubon },
  { id: 'mega', url: 'https://www.megabank.com.tw/personal/savings/foreign-service/forex', parse: parseMega },
];

let failed = 0;
for (const src of SOURCES) {
  try {
    const rates = src.parse(dom(src.url, src.budget)), n = Object.keys(rates).length;
    if (n < 5 || !rates.USD) throw new Error(`only ${n} currencies parsed (USD ${rates.USD ? 'ok' : 'missing'})`);      // a bank page that changed or a challenge page must never overwrite good rates
    console.log(`${src.id}: ${n} currencies, JPY`, JSON.stringify(rates.JPY || null));
    if (dry) continue;
    if (!token) throw new Error('no RATES_TOKEN');
    const r = await fetch(base + '/api/rates/push', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rates-token': token }, body: JSON.stringify({ bank: src.id, updated: Date.now(), rates }) });
    console.log(`${src.id}: push -> HTTP ${r.status} ${await r.text()}`);
    if (!r.ok) failed++;
  } catch (e) { failed++; console.error(`${src.id}: FAILED ${e.message}`); }
}
process.exit(failed ? 1 : 0);
