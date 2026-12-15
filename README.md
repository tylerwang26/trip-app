# trip-app (旅遊管理)

A small shared trip planner on Cloudflare Workers + D1 + R2: several trips, flights / hotels / spots / transport / documents / costs, family members log in with an emailed 6-digit code and can edit together.
Items can carry a photo (plus a gallery), web links and travel-blogger links (tap the picture; "補代表照片" in Settings, see `scripts/ENRICH-MEDIA.md`). Also: "補齊座標" (looks up missing coordinates, you confirm) and "匯出旅遊手冊" (printable booklet for any trip); per-user home, suggested home <-> airport <-> first/last stop legs with a transport mode per leg (default Uber, walk when very close, plane across the sea, boat between islands on dive trips), in-app PDF viewer (pdf.js), thumbnails, and a public tokenised route endpoint used by a fog-map viewer.

## Set up
1. `npm install`, then `npx wrangler d1 create trip-app` and `npx wrangler r2 bucket create trip-app-files`.
2. `cp wrangler.example.jsonc wrangler.jsonc` and fill in the D1 id, `MAIL_FROM` and `ADMIN_EMAILS`.
3. `npx wrangler d1 migrations apply trip-app --remote`
4. `npx wrangler secret put RESEND_API_KEY` (login codes are sent with Resend)
5. `npx wrangler deploy`

Trip data is imported as JSON (`{ "trip": {...}, "items": [...], "expenses": [...] }`, see `scripts/seed_sql.mjs`); no personal data is part of this repository.
`public/pdfjs` is a bundled copy of pdf.js (Apache-2.0).

## v0.19
- 旅遊計算機 (header calculator button / 費用 tab): foreign<->home conversion with the user's bank rate (or the trip fx), tax / discount / split / card-fee helpers, per-trip history (`calc_history`, migration 0011) that can be recorded as an expense. The calculator and the cached rates work offline.
- 旅遊發票 (費用 tab, 掃發票): browser shrinks the photo to 1600 px JPEG, `POST /api/trips/:id/receipt` asks a vision model for JSON (src/receipt.js; same secret names as cal-api: `OPENAI_API_KEY`, else `GOOGLE_API_KEY`, else `ANTHROPIC_API_KEY`; with none of them the Workers AI binding `AI` is the keyless fallback). Photos are forwarded, never stored unless 保留照片 is ticked (then a normal file in R2, linked by `expenses.file_id`).

## v0.20
- 退稅 (tax refund), data-driven: `TAXRULES` in `src/app.html` holds one rule set per country (min spend and its basis, tax rates, fee note, steps, checklist, airports, official links, 'rules as of' date). Only Japan is filled in (2026-11-01 refund method, from the Japan Tourism Agency / Customs pages, checked 2026-12-15); other countries need an official source before they are added.
- Calculator 退稅 tab: pre-tax threshold per person + store + day (running total from `calc_history`, migration 0012 adds the `tf_*` columns), refundable tax, optional operator fee, home-currency estimate.
- 退稅指南 card (行程 tab) and a section in the place popup: nearby tax-free-brand shops from `TF_DATA` (OpenStreetMap, ODbL, inlined in app.html so it works offline). Rebuild the data with `scripts/taxfree/fetch.py` then `build.py` (brand list and official-source notes live in build.py); shops are chain branches by brand, not a verified per-store tax-free list (the official list is not downloadable).

## v0.21
- AI 詢問框 (floating sparkles button in a trip -> bottom sheet): `POST /api/trips/:id/ask` runs a short tool-calling loop on the OpenAI Responses API (`src/ask.js`, key `OPENAI_API_KEY`, model `ASK_MODEL` or gpt-4.1). Tools: `get_itinerary`, `places_near` (OpenStreetMap Overpass mirrors, Nominatim fallback, cached 6 h in the Workers cache), OpenAI built-in `web_search`, `request_location`, `propose_item`. Limits: 7 model rounds, 6 search calls, 4 proposals; per user 12/hour and 40/day, 300/day overall.
- The AI only proposes. A proposal must reference an OSM place that `places_near` really returned in that run (name and coordinates come from OSM, never from the model); the browser shows a card and writes the item (note starts with 'AI 建議・來源') only after 加入行程, with 復原. Viewers see answers but no add button.
- Honest limit: OSM proves a shop exists, where it is and (if tagged) its opening hours. Whether a specific product is in stock can never be verified; web search can only say a chain "may" carry it (with sources). The UI states this on every card.
- Tests: `npm test` (unit tests with injected model / Overpass, no network).
- v0.21.1: the ask endpoint streams NDJSON when the body has `stream: true` (status lines, a ping every 4 s, one final `done` line), so a phone connection never sits idle; whole question budget 45 s (then a partial answer with what was found), Overpass mirrors queried in parallel (7 s) then Nominatim, map lookups of one round in parallel; the client shows a retry button when the connection drops.
- v0.21.2: every place named in an answer gets a 加入行程 card: model prompt + propose_item, server matches answer names / chain aliases against this run's places_near results (autoProposals), a final propose_item-only round, and web-only shops are looked up on the map (Nominatim, bounded) and flagged 地圖位置待確認; the buttons sit right under the card title; viewers see a disabled button with a hint.

## v0.22
- 匯入圖片／PDF: the + button now offers 手動新增 or 匯入圖片／PDF (camera, photo library, PDF; up to 6 files at once). In the browser a PDF with a text layer is read as text (pdf.js, no OCR); a scanned PDF is rendered to at most 6 JPEG pages; photos are shrunk to 1600 px. `POST /api/trips/:id/extract` (editors; 12/h, 40/day, 250/day overall; NDJSON stream) asks the same provider chain as receipts (`callVisionJSON` in `src/receipt.js`) for JSON and re-validates everything in `src/extract.js`: dates come from the printed text (令和／平成／民國 era years, English months), a year-less date is only accepted when exactly one year fits the trip dates, otherwise it stays empty and flagged; coordinates are filled only when Nominatim finds a match near a trip anchor (bounded 30 km), otherwise 地圖位置待確認.
- The user sees an editable preview (checkbox per row, 沒有日期的項目放到 …) and only 確認 writes items through the normal items endpoint (note starts with 匯入・來源：<file>); 復原全部 deletes them again. Files are processed in memory and never stored.
