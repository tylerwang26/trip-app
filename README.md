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
