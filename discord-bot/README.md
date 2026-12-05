# Meal tracker Discord bot

Log meals from Discord and chat with Claude about them. Shares the web app's D1 database and R2 bucket, so anything logged here shows up in the web app and vice versa.

## What it does

| Command | What happens |
|---|---|
| `/log photo: note:` | Photo and/or note → Claude estimates macros → saved as a meal. The note can say when ("lunch yesterday") or correct what the photo shows ("half eaten"). |
| Right-click a message → Apps → **Log meal** | Logs a photo you already posted (its text becomes the note). |
| `/ask message:` | Chat about your meals. Claude can look them up, re-estimate with a correction ("that was a small"), set exact numbers, add a text-only meal, or delete one when asked. Remembers the last 20 turns. |
| `/today date:` | Today's (or another day's) meals and totals. |
| `/forget` | Clears the `/ask` conversation. |

Every change Claude makes is recorded in `meal_edits` (before/after JSON and the reason).

## How it's built

- A Cloudflare Worker that receives Discord **interactions** over HTTPS (no always-on gateway connection, so it costs nothing while idle).
- Replies are deferred: the Worker acknowledges within 3 seconds, then does the download and Claude call in `waitUntil` and edits the reply.
- Discord user → app user via `DISCORD_USER_MAP` (`discordId:google-email`). The bot creates the `users` row by email if the person hasn't signed in to the web app yet.
- Photos go to R2 at `photos/{user_id}/{meal_id}.jpg`, the same layout as the web app.
- Claude Opus 5.5 with server-side refusal fallback enabled.

## Setup

1. **Discord app**: at https://discord.com/developers/applications create an application. Copy the *Application ID* and *Public Key*; under *Bot* copy the token.
2. **Bindings**: in `wrangler.toml`, set `database_id` (the same D1 database as the web app) and fill `DISCORD_USER_MAP`. Find your Discord user id by running any command once: the bot replies with it if you're not mapped.
3. **Secrets**:
   ```sh
   npx wrangler secret put DISCORD_PUBLIC_KEY
   npx wrangler secret put DISCORD_APPLICATION_ID
   npx wrangler secret put ANTHROPIC_API_KEY
   ```
4. **Migrations**: `migrations/0001_core_placeholder.sql` duplicates the web app's tables for standalone testing. When sharing the web app's database, delete it and apply only `0002_discord.sql`.
5. **Deploy**: `npx wrangler deploy`, then set the *Interactions Endpoint URL* in the Discord portal to `https://<worker>/discord/interactions`. Discord sends a signed ping to check it.
6. **Commands**: `DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npx tsx scripts/register-commands.ts`
7. **Install**: from the portal's *Installation* page, add the app to your server or to your own account (so it works in DMs too).

### Mounting inside the web app instead

`src/index.ts` exports `handleDiscord(request, env, ctx)`. The web app has a commented-out mount for `/discord/*`. If you mount it there, that path needs a Cloudflare Access **bypass** policy, since Discord signs its own requests. You can also switch `src/llm/estimate.ts` to the web app's `estimateMeal`, which has the same shape.

## Development

```sh
npm install
npx wrangler d1 migrations apply meal-logger --local
npx tsc            # type check
npx vitest run     # unit + local D1/R2 integration tests (no Discord or Claude calls)
```

## Known limits and guesses

- **Slash commands instead of plain messages.** HTTP interactions can't read normal channel messages, so you can't just drop a photo in a channel. To do that it would need a gateway bot running all the time.
- **Time budget.** Work after the 3-second acknowledgement has about 30 seconds (`waitUntil`). Estimates use low effort to stay inside that. If replies get cut off, move the work to a Cloudflare Queue.
- **Large photos.** The bot asks Discord's media proxy for a copy resized to 1568 px and falls back to the original. Photos over 5 MB after that are rejected.
- **Time zone** defaults to `Asia/Tokyo` (a guess). Change `TIMEZONE`.
- Only the first photo in a message is used.
