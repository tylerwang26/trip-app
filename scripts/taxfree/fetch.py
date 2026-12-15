import json, sys, time, urllib.request, urllib.parse
sys.stdout.reconfigure(encoding='utf8')
URL = 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
UA = 'trip-app-taxfree-research/1.0 (personal family trip planner; one-off offline fetch)'
AREAS = {
  'nagoya': (35.165, 136.900, 7000),
  'ngo': (34.8587, 136.8114, 4000),
  'takayama': (36.140, 137.250, 5000),
  'furukawa': (36.235, 137.187, 3000),
  'shirakawago': (36.262, 136.907, 3500),
}
NAME = 'ドン・キホーテ|ドンキホーテ|ビックカメラ|ビックカメラ|ユニクロ|UNIQLO|ロフト|LOFT|Loft|大丸|松坂屋|ヤマダ|エディオン|ヨドバシ|高島屋|三越|ジーユー|無印良品|MUJI|マツモトキヨシ|マツキヨ|ツルハ|スギ薬局|ウエルシア|サンドラッグ|ココカラ|コスモス|東急ハンズ|ハンズ|3COINS|スリーコインズ|ダイソー|百貨店|免税|Tax.?free|ABC.?MART|ABCマート|ドラッグ|薬局|アピタ|イオン|ヨーカドー|パルコ|PARCO|丸栄|名鉄百貨店|JR名古屋高島屋|ゲートタワー|ラシック|ヒルトン|お土産|土産|みやげ|飛騨'
def q(lat, lon, r):
    return '[out:json][timeout:90];(' + \
      'nwr["shop"]["name"~"%s"](around:%d,%s,%s);' % (NAME, r, lat, lon) + \
      'nwr["shop"~"department_store|mall"](around:%d,%s,%s);' % (r, lat, lon) + \
      'nwr["tax_free"](around:%d,%s,%s);nwr["duty_free"](around:%d,%s,%s);' % (r, lat, lon, r, lat, lon) + \
      ');out tags center;'
out = {}
for k, (la, lo, r) in AREAS.items():
    req = urllib.request.Request(URL, data=urllib.parse.urlencode({'data': q(la, lo, r)}).encode(), headers={'User-Agent': UA})
    for attempt in range(3):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=120)); break
        except Exception as e:
            print(k, 'retry', e); time.sleep(10 * (attempt + 1)); d = None
    out[k] = d['elements'] if d else []
    print(k, len(out[k]), d and d.get('osm3s', {}).get('timestamp_osm_base'))
    time.sleep(5)
json.dump(out, open('raw.json', 'w', encoding='utf8'), ensure_ascii=False)
