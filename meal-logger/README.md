# Meal Log

Snap a photo of a meal (optionally add a note) and Claude estimates calories, protein, carbs, fat and fiber. No manual entry. Runs on Cloudflare Workers with D1 (data), R2 (photos) and Cloudflare Access (Google sign-in). Each Google account gets its own meals and goals. The same Worker also serves a Discord bot for logging and chatting about meals.

## What's in v1

- Photo and/or text logging. The browser shrinks photos to 1568 px JPEG before upload.
- Per-item breakdown (portion, kcal, P/C/F) with a confidence level.
- "Tell Claude what to fix" on any meal: plain-language corrections ("it was 2 eggs", "half portion") re-run the estimate against the original photo.
- Hand edits of the numbers, and delete.
- Daily summary with progress bars against per-user goals, previous/next day navigation, logging to past days.
- Installable to the phone home screen (web manifest), light and dark themes.
- Every change to a meal (web or Discord) is recorded in `meal_edits` with before/after JSON and a reason.

## Layout

```
src/index.ts         Hono routes (/api/*) and the Discord endpoint (/discord/interactions)
src/auth.ts          Cloudflare Access JWT check, email allowlist, user rows
src/estimate.ts      estimateMeal(): Claude vision + structured output
src/llm.ts           Anthropic client and refusal-fallback settings
src/meals.ts         D1 meal helpers, with the meal_edits audit trail
src/time.ts          Time zone helpers for the bot
src/discord/         Discord bot: signature check, commands, /ask chat tools, chat history
scripts/             register-commands.ts (registers the bot's slash commands)
migrations/          D1 schema (0001 users, meals; 0002 discord_chat, meal_edits)
public/              Static front end (no build step)
test/                vitest unit + local D1/R2 integration tests
```

API: `GET /api/me`, `PUT /api/me/goals`, `GET /api/meals?from&to`, `GET /api/summary?from&to&tz_offset_min`, `POST /api/meals` (multipart: photo, note, eaten_at), `POST /api/meals/:id/revise` ({correction}), `PATCH /api/meals/:id`, `DELETE /api/meals/:id`, `GET /api/meals/:id/photo`.

## Run locally

```bash
npm install
cp .env.example .env                # set DEV_USER_EMAIL; set MOCK_ESTIMATE=1 to skip Claude calls
npm run db:migrate:local
npm run dev                         # http://localhost:8787
npm run typecheck
npm test                            # migrates the local DB, then runs vitest (no Discord or Claude calls)
```

`.env` is read only by `wrangler dev`, and only when no `.dev.vars` file exists. It is never uploaded.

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

## Discord bot

| Command | What happens |
|---|---|
| `/log photo: note:` | Photo and/or note → Claude estimates macros → saved as a meal. The note can say when ("lunch yesterday") or correct what the photo shows ("half eaten"). |
| Right-click a message → Apps → **Log meal** | Logs a photo you already posted (its text becomes the note). |
| `/ask message:` | Chat about your meals. Claude can look them up, re-estimate with a correction ("that was a small"), set exact numbers, add a text-only meal, or delete one when asked. Remembers the last 20 turns. |
| `/today date:` | Today's (or another day's) meals and totals. |
| `/forget` | Clears the `/ask` conversation. |

It uses Discord HTTP **interactions** (no always-on gateway connection). The Worker acknowledges within 3 seconds, does the download and Claude call in `waitUntil`, then edits the reply. Discord users map to app users through `DISCORD_USER_MAP` (`discordId:google-email`); the bot creates the `users` row by email if the person hasn't signed in to the web app yet.

Setup:

1. At https://discord.com/developers/applications create an application. Copy the *Application ID* and *Public Key*; under *Bot* copy the token.
2. Fill `DISCORD_USER_MAP` in `wrangler.jsonc`. To find your Discord user id, run any command once: the bot replies with it if you're not mapped.
3. `npx wrangler secret put DISCORD_PUBLIC_KEY` and `npx wrangler secret put DISCORD_APPLICATION_ID`.
4. Deploy, then set the *Interactions Endpoint URL* in the Discord portal to `https://<worker>/discord/interactions`. Discord sends a signed ping to check it.
5. `DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run register-commands`
6. From the portal's *Installation* page, add the app to your server or to your own account (so it works in DMs too).

Known limits:

- **Slash commands instead of plain messages.** HTTP interactions can't read normal channel messages; that would need an always-on gateway bot.
- **Time budget.** Work after the acknowledgement has about 30 seconds. Bot calls use low effort, a 25 s timeout and no retry. If replies get cut off, move the work to a Cloudflare Queue.
- **Photos.** The bot asks Discord's media proxy for a JPEG resized to 1568 px and falls back to the original. Only JPEG, PNG, WebP and GIF are accepted, up to 5 MB. Only the first photo in a message is used.
- **Time zone** comes from `TIMEZONE`, defaulting to the machine's zone (UTC on Cloudflare).

## Model and cost

`CLAUDE_MODEL` defaults to `claude-opus-5-5` with effort `medium`. Rough guess: about 2–5 cents per photo. Set `CLAUDE_MODEL=claude-sonnet-5-5` to cut that roughly in half. Server-side refusal fallback is on, so a rare safety-classifier decline is retried on another model automatically.

Estimates from photos are approximate (portion size is the biggest source of error). The note field and "fix" box are the quickest way to tighten them.
