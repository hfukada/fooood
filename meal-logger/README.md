# Meal Log

Snap a photo of a meal (optionally add a note) and Claude estimates calories, protein, carbs, fat, fiber, calcium and vitamin K. No manual entry. Runs on Cloudflare Workers with D1 (data) and "Sign in with Google", all on the free plan with no payment method. Each Google account gets its own meals and goals. The same Worker also serves a Discord bot for logging and chatting about meals.

## What's in v1

- Photo and/or text logging, up to 8 photos per meal (different dishes, angles, a label). The browser shrinks photos to 1568 px JPEG before upload. Photos are used for the estimate only and are not stored.
- Add photos to an existing meal (📷 next to "Fix"): Claude adds the food in them to the previous estimate (a second plate, a dessert), without re-counting what's already there.
- Per-item breakdown (portion, kcal, P/C/F) with a confidence level. Each item also stores fiber, calcium, vitamin K, a generic food name (e.g. "ice cream") and a category from the `food_categories` table; meal totals are the item sums.
- "Tell Claude what to fix" on any meal: plain-language corrections ("it was 2 eggs", "half portion") re-run the estimate from the previous estimate and note.
- Hand edits of the numbers, and delete.
- Daily summary with progress bars against per-user goal ranges (calories, macros, fiber, calcium, vitamin K), previous/next day navigation, logging to past days.
- Settings: weight, height, age, sex, training hours/week (running, climbing, hard rides), getting-around hours/week (walking, biking for transport) and an optional target weight calculate a low/high range per nutrient (`src/goals.ts`: Mifflin-St Jeor resting × 1.2 plus movement at 9 and 3.5 kcal/kg/h, IOC/ACSM sports guidance, US DRIs). Every number stays editable before saving.
- Optional Garmin link (Profile page, `src/garmin.ts`): a Garmin personal API key, stored AES-256-GCM encrypted under `GARMIN_KEY_SECRET` with the user id as authenticated data, so a copied ciphertext won't open for another user (changing the secret means relinking; it's independent of `SESSION_SECRET`). Linking pulls the last 14 days of Garmin daily summaries (total, active, resting kcal, steps); a cron every 3 hours fetches days that aren't final (a day fetched 2+ days after it is final and never fetched again). With at least 7 worn days (1000+ steps) in the last 14, Calculate ranges uses resting × 1.2 + Garmin's average active kcal instead of the hours, and each worn day's calorie range shifts automatically by 75% of its active kcal minus that average (±800 cap; today only up), with carbs moving by the same energy (÷ 4). Hand-set day goals win per nutrient. MCP `daily_totals` shows each day's burn next to intake.
- Trends view: one chart per nutrient over 7/30/90 days with daily bars, a 7-day average and the goal line, plus a table view. Chart.js 4.6.2 is loaded from jsDelivr (with an integrity hash) only when Trends is opened.
- Breakdowns view: any nutrient over a date range, summed or averaged per logged day, by day/week/month or in total, grouped by category, food, time of day or weekday, with filters on each (`GET /api/explore`; the work happens in `public/app.js`). `GET /api/foods` (`src/foods.ts`) remains for the Discord bot and API use.
- My foods: a per-user library of foods eaten often, with exact nutrition per unit (e.g. "1 slice (6-slice loaf)", 160 kcal). Every estimate (web, Discord, photo or text, and revisions) gets the library; matched items carry `my_food_id` and `my_food_units`, and the server sets their numbers to units × the library values (`src/myfoods.ts`). Manage it in the My foods tab. Library items show ★.
- Item edits: tap an item in a meal to edit its name, portion, amount and numbers. Changing the amount scales every number; typing a number sets just that one. The meal's totals move by the item's change and the meal is marked edited. "Also save to My foods" saves the item per unit (per piece for countable portions like "2 slices", the whole portion otherwise), or updates the entry with the same name (`PUT /api/meals/:id/items/:index`).
- One-day goal changes (e.g. more calories and carbs on a long-run day): set through the MCP server (`set_day_goals`, `clear_day_goals`, `list_day_goals`) or `PUT /api/day-goals/:date`, per nutrient `{shift}` (moves both ends of the usual range) or `{min, max}` (replaces it) and an optional note (`src/daygoals.ts`). The app shows them on the day summary and in Trends but has no control for them. `period_summary` judges each day against its own ranges.
- Installable to the phone home screen (web manifest), light and dark themes.
- Every change to a meal (web or Discord) is recorded in `meal_edits` with before/after JSON and a reason.

## Layout

```
src/index.ts         Hono routes (/api/*, /auth/*) and the Discord endpoint (/discord/interactions); the default export wraps it in OAuthProvider
src/auth.ts          Sign in with Google, session cookie, email allowlist, user rows
src/oauth.ts         OAuth 2.1 for the MCP server: provider setup and the /oauth/authorize consent page
src/mcp.ts           MCP server at /mcp: read tools over src/stats.ts and src/foods.ts, write tools over src/actions.ts
src/actions.ts       Write actions shared by the web API and the MCP server (log, revise, edit meals; save settings)
src/stats.ts         Daily totals, period summaries and meal lists over local dates
src/estimate.ts      estimateMeal(): Claude vision + structured output
src/llm.ts           Anthropic client and refusal-fallback settings
src/meals.ts         D1 meal helpers, with the meal_edits audit trail
src/myfoods.ts       "My foods" library: CRUD and applying exact library values to estimated items
src/daygoals.ts      One-day goal changes: validation, applying them to the usual goals, storage
src/garmin.ts        Optional Garmin link: encrypted key, daily-summary sync, measured-burn averages
src/time.ts          Time zone helpers for the bot
src/discord/         Discord bot: signature check, commands, /ask chat tools, chat history
scripts/             register-commands.ts (registers the bot's slash commands); backfill-items.ts (one-off, below); import-meals.ts
migrations/          D1 schema (0001 users, meals; 0002 discord_chat, meal_edits; 0003 calcium, vitamin K; 0004 profile and goal ranges; 0005 food categories; 0006 poultry merged into meat; 0007 my_foods; 0008 habits; 0009 meal photos; 0010 day_goals; 0011 garmin; 0012 sessions)
public/              Static front end (no build step)
test/                vitest unit + local D1 integration tests
```

API: `GET /api/me`, `PUT /api/me/goals`, `GET /api/meals?from&to`, `GET /api/summary?from&to&tz_offset_min`, `POST /api/meals` (multipart: photo (repeatable, up to 8), note, eaten_at), `POST /api/meals/:id/revise` ({correction} as JSON, or multipart with correction and photo fields to add food from photos), `PATCH /api/meals/:id`, `DELETE /api/meals/:id`, `GET /api/my-foods` ({foods, categories}), `POST /api/my-foods`, `PUT /api/my-foods/:id`, `DELETE /api/my-foods/:id`, `GET /api/day-goals?from&to` (local dates, optional), `PUT /api/day-goals/:date` ({goals: {calories: {shift: 600} | {min, max} | null, ...}, note}), `DELETE /api/day-goals/:date`, `GET /api/garmin`, `PUT /api/garmin` ({api_key}), `POST /api/garmin/sync`, `DELETE /api/garmin`.

Auth: `GET /auth/login`, `GET /auth/callback`, `GET /auth/logout`.

## Run locally

```bash
npm install
cp .env.example .env                # set DEV_USER_EMAIL; set MOCK_ESTIMATE=1 to skip Claude calls
npm run db:migrate:local
npm run dev                         # http://localhost:8787
npm run typecheck
npm test                            # migrates the local DB, then runs vitest (no Discord or Claude calls)
```

## Configuration

| Where | What | Deployed? |
|---|---|---|
| `wrangler.jsonc` `"vars"` | Non-sensitive config: `TIMEZONE`, `GOOGLE_CLIENT_ID`, `CLAUDE_MODEL`, `PUBLIC_URL` | Yes, on every `npm run deploy` (committed, visible in the dashboard) |
| `.env.prod` (gitignored) | Secrets and private config: `ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`, `GARMIN_KEY_SECRET`, `ALLOWED_EMAILS`, `DISCORD_PUBLIC_KEY`, `DISCORD_APPLICATION_ID`, `DISCORD_USER_MAP` | Yes, by `npm run deploy:all` or `npm run secrets:push` (stored encrypted; kept across deploys) |
| `.env` (gitignored) | Local overrides: `DEV_USER_EMAIL`, `MOCK_ESTIMATE`, empty `GOOGLE_CLIENT_ID`, optional `ANTHROPIC_API_KEY` | No. Read only by `wrangler dev`, and only when no `.dev.vars` file exists |

- Deploys overwrite `"vars"`, so dashboard edits to them are lost. Change them in `wrangler.jsonc`.
- `secrets:push` (`wrangler secret bulk`) adds or updates secrets but never deletes; remove one with `npx wrangler secret delete NAME`.

## Deploy

1. `npx wrangler login`
2. Create the D1 database and the OAuth KV namespace with Terraform (`../infra/README.md`), then paste `d1_database_id` and `oauth_kv_id` into `wrangler.jsonc`.
3. In `wrangler.jsonc` set `GOOGLE_CLIENT_ID`.
4. `cp .env.prod.example .env.prod` and fill it in, including `ALLOWED_EMAILS` (kept out of git).
5. `npm run deploy:all`. The URL is `https://fooood.oog.fukada.us` (the `routes` custom domain in `wrangler.jsonc`; the workers.dev URL is turned off).

`deploy:all` is the whole deployment, and is what to run for every later release too:

- `npm run db:migrate`: applies new D1 migrations (asks to confirm when run in a terminal; Cloudflare takes a backup first).
- `wrangler deploy --secrets-file .env.prod`: bundles and uploads the Worker and `public/`, replaces `"vars"` with those in `wrangler.jsonc`, and uploads the secrets in `.env.prod` with the same version. Secrets are added or updated, never deleted.

`.env.prod` values expand `$VAR`, and real environment variables override file values; escape a literal `$` as `\$`. The single steps still exist: `npm run db:migrate`, `npm run deploy` (no secrets), `npm run secrets:push`.

## Google sign-in

The Worker does "Sign in with Google" itself (OpenID Connect with PKCE), then keeps you signed in with its own session. Only emails in `ALLOWED_EMAILS` (a secret in `.env.prod`) get in; an empty list lets nobody in. The list is checked on every request, so removing an email takes effect immediately.

- Sessions: a random token in the `__Host-session` cookie, its SHA-256 in the D1 `sessions` table. 30 days, extended while in use (at most one write a day). Sign out deletes the row, so a copied cookie stops working too; the daily cron deletes expired rows. To sign everyone out: `DELETE FROM sessions`.
- `SESSION_SECRET` only signs the 10-minute `__Host-login` cookie (state, nonce, PKCE verifier) between `/auth/login` and `/auth/callback`.
- Writes (`POST`, `PUT`, `PATCH`, `DELETE`) to `/api/*` and the consent form must carry this origin's `Origin` header, because `SameSite=Lax` lets any `*.fukada.us` page send the cookie. Requests with no `Origin` or `Sec-Fetch-Site` (scripts) aren't browser pages and pass.
- Headers: static files get a Content-Security-Policy and friends from `public/_headers`; Worker responses get them in `securityHeaders` (`src/index.ts`). Unexpected errors answer `{"error":"Server error"}`; details go to the logs.

Google Cloud Console → APIs & Services:

1. **OAuth consent screen:** External, Testing mode. Add both Google accounts as test users.
2. **Credentials → Create OAuth client ID → Web application:**
   - Authorized JavaScript origin: `https://fooood.oog.fukada.us`
   - Authorized redirect URI: `https://fooood.oog.fukada.us/auth/callback`
3. Put the client ID in `GOOGLE_CLIENT_ID` (`wrangler.jsonc`) and the secret in `GOOGLE_CLIENT_SECRET` (`.env.prod`).

Locally, `.env` sets `GOOGLE_CLIENT_ID=` (empty) and `DEV_USER_EMAIL` stands in for sign-in. To try real sign-in locally, remove that line, put `GOOGLE_CLIENT_SECRET` and `SESSION_SECRET` in `.env`, and add `http://localhost:8787` and `http://localhost:8787/auth/callback` to the OAuth client.

`/discord/interactions` isn't behind sign-in; the bot verifies Discord's request signatures itself.

## MCP server (for other agents)

`https://fooood.oog.fukada.us/mcp` is a remote MCP server (Streamable HTTP) that lets an agent read and change one user's data. Anything the web API does, a tool does too.

Read tools (every grant):

| Tool | Returns |
|---|---|
| `get_profile` | Profile, goal ranges, time zone, today's local date, nutrient keys, food categories |
| `daily_totals(from, to)` | Meal count and nutrient totals per logged local date |
| `period_summary(from, to)` | Days logged; per nutrient the total, average per logged day, and days below, within or above the goal |
| `top_foods(from, to, nutrient, group, search, limit)` | Top foods or categories for one nutrient, with shares (same query as the Discord bot) |
| `list_meals(from, to, limit)` | Meals with per-item foods, portions and categories |
| `get_meal(id)` | One meal; an item's index is its position in `items` |
| `list_my_foods` | The My foods library |
| `suggest_goals(profile?)` | Suggested goal ranges for a profile (saved one by default); saves nothing |

Write tools (only when the user ticks "Also let it log, edit and delete…" on the consent page; it's ticked by default):

| Tool | Does | Same as |
|---|---|---|
| `log_meal(note?, image_base64?, media_type?, eaten_at?)` | Estimate and save a meal | `POST /api/meals` |
| `revise_meal(id, correction)` | Re-estimate from a correction | `POST /api/meals/:id/revise` |
| `update_meal(id, title?, note?, eaten_at?, <nutrients>?)` | Set fields by hand | `PATCH /api/meals/:id` |
| `edit_meal_item(id, index, name, portion, units, library, my_food_unit?, <nutrients>?)` | Hand-edit one item; totals follow | `PUT /api/meals/:id/items/:index` |
| `delete_meal(id)` | Delete a meal | `DELETE /api/meals/:id` |
| `save_my_food(id?, name, unit, …)` | Add or replace a My foods entry | `POST`/`PUT /api/my-foods` |
| `delete_my_food(id)` | Remove a My foods entry | `DELETE /api/my-foods/:id` |
| `update_settings(profile?, goals?)` | Merge profile fields and per-nutrient goals | `PUT /api/me/settings` |

Changes made through MCP are recorded in `meal_edits` with source `mcp`. `eaten_at` takes local `YYYY-MM-DDTHH:MM` or ISO 8601 with an offset.

Dates are local dates in `TIMEZONE`; one call covers at most 366 days.

Access is OAuth 2.1 (`@cloudflare/workers-oauth-provider`, state in the `OAUTH_KV` namespace):

- Clients find everything from the `401` on `/mcp`: `/.well-known/oauth-protected-resource/mcp`, then `/.well-known/oauth-authorization-server`. They register themselves at `/oauth/register` (dynamic registration) or use a Client ID Metadata Document.
- `/oauth/authorize` signs you in with Google (same allowlist), then shows a consent page naming the app and where access goes. Tokens only reach the user who approved them. Grants made before write tools existed are read-only: remove and re-add the connector to get write access.
- Every `/mcp` request checks `ALLOWED_EMAILS` again, so removing an email cuts off its agents too.
- Tokens are issued for exactly `PUBLIC_URL/mcp`. To try it locally, set `PUBLIC_URL=http://localhost:8787` in `.env` (plain `http` is accepted only on localhost).

Connecting:

- Claude (claude.ai or the apps): Settings → Connectors → Add custom connector → `https://fooood.oog.fukada.us/mcp`.
- Claude Code: `claude mcp add --transport http fooood https://fooood.oog.fukada.us/mcp`, then `/mcp` to sign in.

## Discord bot

| Command | What happens |
|---|---|
| `/log photo: note:` | Photo and/or note → Claude estimates macros → saved as a meal. The note can say when ("lunch yesterday") or correct what the photo shows ("half eaten"). |
| Right-click a message → Apps → **Log meal** | Logs a photo you already posted (its text becomes the note). |
| `/ask message:` | Chat about your meals. Claude can look them up, re-estimate with a correction ("that was a small"), set exact numbers, add a text-only meal, delete one when asked, or answer pattern questions ("top calcium sources this month", "how many calories from ice cream this week") with the same queries as the Foods view. Remembers the last 20 turns. |
| `/today date:` | Today's (or another day's) meals and totals. |
| `/forget` | Clears the `/ask` conversation. |

It uses Discord HTTP **interactions** (no always-on gateway connection). The Worker acknowledges within 3 seconds, does the download and Claude call in `waitUntil`, then edits the reply. Discord users map to app users through `DISCORD_USER_MAP` (`discordId:google-email`); the bot creates the `users` row by email if the person hasn't signed in to the web app yet.

Setup:

1. At https://discord.com/developers/applications create an application. Copy the *Application ID* and *Public Key*; under *Bot* copy the token.
2. Fill `DISCORD_USER_MAP` in `.env.prod`. To find your Discord user id, run any command once: the bot replies with it if you're not mapped.
3. Put `DISCORD_PUBLIC_KEY` and `DISCORD_APPLICATION_ID` in `.env.prod`, then `npm run deploy:all` (or just `npm run secrets:push`).
4. Deploy, then set the *Interactions Endpoint URL* in the Discord portal to `https://<worker>/discord/interactions`. Discord sends a signed ping to check it.
5. `DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run register-commands`
6. From the portal's *Installation* page, add the app to your server or to your own account (so it works in DMs too).

Known limits:

- **Slash commands instead of plain messages.** HTTP interactions can't read normal channel messages; that would need an always-on gateway bot.
- **Time budget.** Work after the acknowledgement has about 30 seconds. Bot calls use low effort, a 25 s timeout and no retry. If replies get cut off, move the work to a Cloudflare Queue.
- **Photos.** The bot asks Discord's media proxy for a JPEG resized to 1568 px and falls back to the original. Only JPEG, PNG, WebP and GIF are accepted, up to 5 MB. Only the first photo in a message is used.
- **Time zone** comes from `TIMEZONE` in `wrangler.jsonc`; if empty, the machine's zone (UTC on Cloudflare).

## Food categories

Claude must pick each item's category from the `food_categories` table (seeded by migration 0005). To change the list, add a migration or run SQL against D1; new estimates use the current rows, and items keep the slug they were saved with.

## Backfilling per-item details

Items logged before migration 0005 have no food name, category, fiber, calcium or vitamin K; they show as "Uncategorized" and are counted as missing in the Foods view. To fill them once (one low-effort Claude call per meal; calories and macros untouched; the meal's fiber, calcium and vitamin K become the item sums; each change recorded in `meal_edits`):

```sh
npm run db:migrate                    # adds food_categories in production
npm run backfill:items -- --remote    # reads ANTHROPIC_API_KEY from .env.prod
```

Without `--remote` it runs against local D1. Re-running only touches meals that still have an item without a category.

## Importing meals from another log

`scripts/import-meals.ts` imports a JSON file of meals (see `import/`, gitignored) for one user. Given numbers are kept; null item fat, calcium or vitamin K are estimated by Claude. Re-running skips meals already imported.

```sh
npm run import:meals -- import/<file>.json --email you@example.com --remote
```

## Model and cost

`CLAUDE_MODEL` defaults to `claude-opus-5-6` with effort `medium`. Rough guess: about 2–5 cents per photo. Set `"CLAUDE_MODEL": "claude-sonnet-5-6"` in `wrangler.jsonc` to cut that roughly in half. Server-side refusal fallback is on, so a rare safety-classifier decline is retried on another model automatically.

Estimates from photos are approximate (portion size is the biggest source of error). The note field and "fix" box are the quickest way to tighten them.
