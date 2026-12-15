import json, math, sys
sys.stdout.reconfigure(encoding='utf8')
raw = json.load(open('raw.json', encoding='utf8'))
WD = {'Q1185381': 'donki', 'Q26070': 'uniqlo', 'Q4903531': 'bic', 'Q168467': 'yodobashi', 'Q5358428': 'loft', 'Q8014776': 'matsukiyo', 'Q708789': 'muji', 'Q3116938': 'matsuzakaya'}
def brand(t):
    n = (t.get('name') or '') + ' ' + (t.get('name:en') or '')
    b = WD.get(t.get('brand:wikidata'))
    if b: return b
    if 'ドン・キホーテ' in n or 'Don Quijote' in n: return 'donki'
    if 'ビックカメラ' in n: return 'bic'
    if 'ヨドバシ' in n: return 'yodobashi'
    if 'ユニクロ' in n or 'UNIQLO' in n: return 'uniqlo'
    if 'マツモトキヨシ' in n: return 'matsukiyo'
    if 'ロフト' in n or n.strip().startswith('Loft'): return 'loft'
    if '無印良品' in n or 'MUJI' in n: return 'muji'
    if '松坂屋' in n and 'Matsuzakaya' in (t.get('name:en') or ''): return 'matsuzakaya'
    return None
def hav(a, b, c, d):
    p = math.pi / 180; x = math.sin((c - a) * p / 2) ** 2 + math.cos(a * p) * math.cos(c * p) * math.sin((d - b) * p / 2) ** 2
    return 12742000 * math.asin(math.sqrt(x))
shops = []
for k, els in raw.items():
    for e in els:
        t = e['tags']; b = brand(t)
        if not b or t.get('shop') in (None, 'massage', 'hairdresser'): continue
        lat = e.get('lat') or (e.get('center') or {}).get('lat'); lon = e.get('lon') or (e.get('center') or {}).get('lon')
        if lat is None: continue
        name = t.get('name') or t.get('name:en') or ''
        en = t.get('name:en') or ''
        if any(abs(s['lat'] - lat) < 0.0006 and abs(s['lon'] - lon) < 0.0006 and s['b'] == b for s in shops): continue   # same shop mapped twice (node + building)
        shops.append({'b': b, 'n': name, 'e': en if en != name else '', 'lat': round(lat, 5), 'lon': round(lon, 5), 'h': t.get('opening_hours') or '', 'o': e['type'][0] + str(e['id'])})
BR = {
 'donki': {'n': 'ドン・キホーテ', 'zh': '唐吉訶德', 'cat': '綜合量販・藥妝・伴手禮', 'ev': 'https://www.donki.com/en/tax_free/', 'note': '官網有免稅說明；PPIH 2026/10/5 公告：退款申請不收手續費，但選「機場領現金」要付退稅業者手續費'},
 'bic': {'n': 'ビックカメラ', 'zh': 'BicCamera', 'cat': '家電・相機・藥妝', 'ev': 'https://www.biccamera.co.jp/pdf/news/2025/20250612.pdf', 'note': '集團公告全櫃檯可辦免稅（2025/6）；新制退款方式請於店內詢問'},
 'yodobashi': {'n': 'ヨドバシカメラ', 'zh': '友都八喜', 'cat': '家電・相機', 'ev': 'https://www.yodobashi.com/ec/support/news/2610280032675/index.html', 'note': '官方公告已因應新制；名古屋店屬「市中退稅服務」11 店之一（可先在店內領現金退稅，但出國時仍須海關確認，未通過會向登錄的信用卡扣回）'},
 'matsuzakaya': {'n': '松坂屋名古屋店', 'zh': '松坂屋', 'cat': '百貨公司', 'ev': 'https://www.matsuzakaya.co.jp/nagoya/inbound/en/', 'note': '設免稅櫃台；官網各頁對櫃台樓層寫法不一（本館 6F／南館 3F），請先電洽 052-251-1111；舊制頁面曾標示手續費約 1.1–1.55%，新制請現場確認'},
 'uniqlo': {'n': 'UNIQLO', 'zh': '優衣庫', 'cat': '服飾', 'ev': 'https://www.uniqlo.com/jp/en/free-wifi/tax/payment.html', 'note': '官網有免稅頁；不同分店、同商場不同店不能合併計算；部分店不辦理，以店頭標示為準'},
 'loft': {'n': 'ロフト', 'zh': 'LOFT', 'cat': '雜貨・文具・美妝', 'ev': 'https://www.loft.co.jp/zh-cn/tax_free.html', 'note': '約 24 間分店辦理免稅（2025/12 新聞稿）；是否含此店請看店頭標示'},
 'matsukiyo': {'n': 'マツモトキヨシ', 'zh': '松本清', 'cat': '藥妝', 'ev': 'https://www.matsukiyo.co.jp/store/online/search?campaign=ECP_0005', 'note': '官網店舖頁會標示「免税対応」，各店不同'},
 'muji': {'n': '無印良品', 'zh': '無印良品', 'cat': '生活雜貨・服飾', 'ev': 'https://faq.muji.com/', 'note': '官方 FAQ：免稅依店舖而異，且只限購買當日受理'},
}
used = {s['b'] for s in shops}
out = {'v': 1, 'country': 'JP', 'asof': '2026-12-15', 'source': {'name': 'OpenStreetMap contributors（ODbL 1.0）', 'url': 'https://www.openstreetmap.org/copyright', 'fetched': '2026-12-15', 'via': 'Overpass API（maps.mail.ru 鏡像）'},
  'method': '依品牌名稱／Wikidata 品牌在名古屋、高山、古川、白川鄉周邊取出的分店座標；「該品牌辦理免稅」來自各品牌官網或新聞稿，但無法逐店確認',
  'brands': {k: v for k, v in BR.items() if k in used}, 'shops': shops}
json.dump(out, open('taxfree-jp.json', 'w', encoding='utf8'), ensure_ascii=False, separators=(',', ':'))
from collections import Counter
print(len(shops), Counter(s['b'] for s in shops))
import os; print(os.path.getsize('taxfree-jp.json'))
for s in shops:
    if s['lat'] > 36: print(s)
