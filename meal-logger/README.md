# Meal Log

Snap a photo of a meal (optionally add a note) and Claude estimates calories, protein, carbs, fat and fiber. No manual entry. Runs on Cloudflare Workers with D1 (data), R2 (photos) and Cloudflare Access (Google sign-in). Each Google account gets its own meals and goals.

## What's in v1

- Photo and/or text logging. The browser shrinks photos to 1568 px JPEG before upload.
- Per-item breakdown (portion, kcal, P/C/F) with a confidence level.
- "Tell Claude what to fix" on any meal: plain-language corrections ("it was 2 eggs", "half portion") re-run the estimate against the original photo.
- Hand edits of the numbers, and delete.
- Daily summary with progress bars against per-user goals, previous/next day navigation, logging to past days.
- Installable to the phone home screen (web manifest), light and dark themes.

## Layout

```
src/index.ts     Hono routes (/api/*); /discord/* mount point for the bot
src/auth.ts      Cloudflare Access JWT check, email allowlist, user rows
src/estimate.ts  estimateMeal(): Claude vision + structured output (shared with the Discord bot)
src/meals.ts     D1 helpers
migrations/      D1 schema (users, meals)
public/          Static front end (no build step)
```

API: `GET /api/me`, `PUT /api/me/goals`, `GET /api/meals?from&to`, `GET /api/summary?from&to&tz_offset_min`, `POST /api/meals` (multipart: photo, note, eaten_at), `POST /api/meals/:id/revise` ({correction}), `PATCH /api/meals/:id`, `DELETE /api/meals/:id`, `GET /api/meals/:id/photo`.

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars      # set DEV_USER_EMAIL; set MOCK_ESTIMATE=1 to skip Claude calls
npm run db:migrate:local
npm run dev                         # http://localhost:8787
```

## Deploy

1. `npx wrangler login`
2. `npx wrangler d1 create meal-logger`, then paste the `database_id` into `wrangler.jsonc`.
3. `npx wrangler r2 bucket create meal-logger-photos`
4. `npm run db:migrate`
5. `npx wrangler secret put ANTHROPIC_API_KEY` (key from console.anthropic.com).
6. `npm run deploy`. Note the URL, e.g. `https://meal-logger.<you>.workers.dev`.

## Google sign-in (Cloudflare Access)

Access does the Google login in front of the Worker, so the app never handles passwords or OAuth tokens. It's free for up to 50 users.

1. In Google Cloud Console, create an OAuth client (Web application) with redirect URI `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`.
2. In Cloudflare Zero Trust: Settings → Authentication → Login methods → add Google, paste the client ID and secret.
3. Access → Applications → Add → Self-hosted. Domain: your Worker's hostname. Policy: Allow, Include → Emails → your two Google addresses. Login method: Google only.
4. Copy the application's **AUD tag**. In `wrangler.jsonc` set `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`), `ACCESS_AUD`, and `ALLOWED_EMAILS` (same two emails, comma-separated). Redeploy.

The Worker verifies the Access JWT on every `/api` call and rejects anything else, so the Worker can't be reached around Access. Locally, with `ACCESS_TEAM_DOMAIN` empty, `DEV_USER_EMAIL` is used instead.

**Discord bot:** add a second Access application for path `/discord/*` on the same hostname with a **Bypass** policy (Everyone), since Discord's servers can't sign in. The bot verifies Discord's request signatures itself.

## Model and cost

`CLAUDE_MODEL` defaults to `claude-opus-5-5` with effort `medium`. Rough guess: about 2–5 cents per photo. Set `CLAUDE_MODEL=claude-sonnet-5-5` to cut that roughly in half. Server-side refusal fallback is on, so a rare safety-classifier decline is retried on another model automatically.

Estimates from photos are approximate (portion size is the biggest source of error). The note field and "fix" box are the quickest way to tighten them.
