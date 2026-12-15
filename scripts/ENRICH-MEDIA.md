# Photos and links for the items of a new trip

Every spot / hotel / meal can show a photo (left column, under the time) and, when you tap it, a list of web links and travel-blogger posts.

## 1. In the app (no setup)
Settings → **補代表照片**: looks each item up on Wikipedia (zh → ja → en) and proposes a freely licensed photo plus the Wikipedia link. You tick the ones you want. Restaurants and small shops usually have no Wikipedia page; paste a photo URL in the item's edit form instead (it also takes one link per line: `title | https://url | blog` or `web`).

## 2. Blogger links and hotel / restaurant photos (research, run with Claude)
Ask Claude Code (or any agent with web search) to research every hotel / spot / meal item and return `media.json` for `scripts/apply_media.mjs`. Rules that were agreed for this app:
- Links per item: 1–2 official / tourism-board pages (`k: "web"`) plus 2–3 travel-blog posts (`k: "blog"`). **Taiwanese bloggers in Traditional Chinese come first** (pixnet 痞客邦, 方格子 vocus, personal blogs).
- **Blog posts older than 3 years are dropped.** Check the date on the page itself (pixnet shows it by the title; a vocus article id starts with a hex unix timestamp). If the date cannot be found, say so rather than guess. Drop dead pages (403/404).
- **Photos need enough resolution: at least 1200 px wide whenever the source has one** (the official site's largest version if nothing bigger exists, never below ~1000 px). Check the real pixel size. For Wikimedia thumbnails ask for the `1920px-` rendition. The in-app lookup skips anything under 1000 px.
- **Hotels: the main photo is the EXTERIOR (building from outside) whenever one exists**; official sites often have none, so look on Wikimedia Commons (free) or travel sites. Interior / restaurant / bath photos go into the gallery (`images`) after it.
- Never invent URLs; open every link before it goes in.
- Hotels and restaurants: use the official restaurant / dining page and one photo from it (verify it loads as an image).
- Put the year in `by`, e.g. `痞客邦 某某（2025）`.
Then: `node scripts/apply_media.mjs <trip-id> media.json > media.sql` and `npx wrangler d1 execute trip-app --remote --file media.sql`.
