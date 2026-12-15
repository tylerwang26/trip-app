// fetch_rates.mjs - trip-app v0.17 (2026-12-15)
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

function dom(url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rates-'));
  try {
    const r = spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${dir}`, '--virtual-time-budget=15000', '--dump-dom', url],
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

const SOURCES = [
  { id: 'bot', url: 'https://rate.bot.com.tw/xrt?Lang=zh-TW', parse: parseBot },
  { id: 'esun', url: 'https://www.esunbank.com/zh-tw/personal/deposit/rate/forex/foreign-exchange-rates', parse: parseEsun },
];

let failed = 0;
for (const src of SOURCES) {
  try {
    const rates = src.parse(dom(src.url)), n = Object.keys(rates).length;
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
