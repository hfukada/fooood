import type { Env } from "../env";
import { tz } from "../env";
import { estimateMeal, MAX_PHOTOS } from "../estimate";
import { insertMeal, listMeals, toBase64, totals } from "../meals";
import { trySavePhotos } from "../photos";
import { BOT_LLM, chat } from "./chat";
import { appendChat, clearChat } from "./history";
import { resolveUser } from "./users";
import { addDays, localDate, localDateTime, localDayRange, parseLocalDateTime } from "../time";
import { type DownloadedImage, downloadImage, editOriginal, isImage, truncate } from "./api";
import { verifyDiscordRequest } from "./verify";
import { type Attachment, type Interaction, InteractionType, invoker, MessageFlags, ResponseType } from "./types";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const reply = (content: string, ephemeral = false) =>
  json({ type: ResponseType.CHANNEL_MESSAGE, data: { content: truncate(content), flags: ephemeral ? MessageFlags.EPHEMERAL : 0, allowed_mentions: { parse: [] } } });
const deferred = () => json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE });

/**
 * Discord interactions endpoint. Mount at e.g. /discord/interactions and set
 * that URL as the "Interactions Endpoint URL" in the Discord developer portal.
 */
export async function handleDiscord(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await request.text();
  const ok = await verifyDiscordRequest(env.DISCORD_PUBLIC_KEY, request.headers.get("x-signature-ed25519"), request.headers.get("x-signature-timestamp"), body);
  if (!ok) return new Response("Bad signature", { status: 401 });

  const i = JSON.parse(body) as Interaction;
  if (i.type === InteractionType.PING) return json({ type: ResponseType.PONG });
  if (i.type !== InteractionType.APPLICATION_COMMAND || !i.data) return reply("Unsupported interaction.", true);

  const who = invoker(i);
  if (!who) return reply("Could not tell who sent this.", true);
  const user = await resolveUser(env, who.id);
  if (!user) {
    return reply(`This Discord account isn't linked to the meal tracker. Your Discord user id is \`${who.id}\`; add it to DISCORD_USER_MAP with your Google email.`, true);
  }

  // Slow work (downloads, Claude calls) runs after we acknowledge, then edits the reply.
  const later = (work: () => Promise<string>) => {
    ctx.waitUntil(work().catch((e) => `Something went wrong: ${(e as Error).message ?? e}`).then((text) => editOriginal(i.application_id, i.token, text)));
    return deferred();
  };

  const opt = (name: string) => i.data!.options?.find((o) => o.name === name)?.value;

  switch (i.data.name) {
    case "log": {
      const attId = opt("photo") as string | undefined;
      const att = attId ? i.data.resolved?.attachments?.[attId] : undefined;
      const note = (opt("note") as string | undefined)?.trim() || null;
      if (att && !isImage(att)) return reply("That attachment doesn't look like a photo.", true);
      if (!att && !note) return reply("Add a photo, a note, or both.", true);
      return later(() => logMeal(env, user.id, att ? [att] : [], note));
    }
    case "Log meal": {
      const msg = i.data.target_id ? i.data.resolved?.messages?.[i.data.target_id] : undefined;
      if (!msg) return reply("Could not read that message.", true);
      const photos = msg.attachments.filter(isImage);
      const note = msg.content.trim() || null;
      if (!photos.length && !note) return reply("That message has no photo or text to log.", true);
      return later(async () => {
        const text = await logMeal(env, user.id, photos.slice(0, MAX_PHOTOS), note);
        return photos.length > MAX_PHOTOS ? `${text}\n_Only the first ${MAX_PHOTOS} photos were used._` : text;
      });
    }
    case "ask": {
      const text = String(opt("message") ?? "").trim();
      if (!text) return reply("Ask me something.", true);
      return later(async () => `> ${text.slice(0, 300)}\n${await chat(env, user.id, text)}`);
    }
    case "today":
      return reply(await daySummary(env, user.id, String(opt("date") ?? "")));
    case "forget":
      await clearChat(env, user.id);
      return reply("Cleared our conversation. Your meals are untouched.", true);
    default:
      return reply("Unknown command.", true);
  }
}

export async function logMeal(env: Env, userId: string, atts: Attachment[], note: string | null): Promise<string> {
  const zone = tz(env);
  const downloaded: DownloadedImage[] = await Promise.all(atts.map(downloadImage));
  const images = downloaded.map((i) => ({ base64: toBase64(i.bytes), mediaType: i.mediaType }));
  const now = new Date();
  const est = await estimateMeal(env, {
    images, note: note ?? undefined,
    nowLocal: `${localDate(now, zone)} ${localDateTime(now, zone)}`, userId,
  }, BOT_LLM);
  const eatenAt = (est.eaten_at_local && parseLocalDateTime(est.eaten_at_local, zone)) || now;
  const meal = await insertMeal(env, { id: crypto.randomUUID(), userId, eatenAt: eatenAt.toISOString(), note, source: "discord" }, est, "logged from Discord");
  await trySavePhotos(env, userId, meal.id, images);
  const { start, end } = localDayRange(localDate(eatenAt, zone), localDate(eatenAt, zone), zone);
  const day = totals(await listMeals(env, userId, start, end));
  const items = est.items.slice(0, 8).map((it) => `• ${it.name} (${it.portion}): ${macroLine({ calories: it.calories, protein_g: it.protein_g, carbs_g: it.carbs_g, fat_g: it.fat_g })}`).join("\n");
  const text = [
    `**${est.title}**: ${macroLine(est)}`,
    items,
    `_${est.confidence} confidence. ${est.notes}_`,
    `${eatenAt.getTime() === now.getTime() ? "Today" : localDateTime(eatenAt, zone)} total: ${macroLine(day)}`,
    "Wrong? Use `/ask` to fix it, e.g. `/ask that was a half portion`.",
  ].filter(Boolean).join("\n");
  // So a follow-up /ask knows which meal "this" is. The meal is already saved, so a failure here only costs that context.
  try {
    await appendChat(env, userId, `/log ${note ?? ""}${atts.length ? ` (${atts.length > 1 ? `${atts.length} photos` : "photo"} attached)` : ""}`.trim(), `${text}\n[meal_id: ${meal.id}]`);
  } catch (e) {
    console.error("could not save /log to chat history", e);
  }
  return text;
}

type Macros = { calories: number | null; protein_g: number | null; carbs_g: number | null; fat_g: number | null;
  fiber_g?: number | null; calcium_mg?: number | null; vitamin_k_mcg?: number | null };
const r = (n: number | null) => Math.round(n ?? 0);
/** Items are shown with the four macros only (to fit Discord's limit); meals and totals also show fiber, calcium and vitamin K. */
function macroLine(m: Macros) {
  const extra = m.fiber_g === undefined ? "" :
    ` · Fiber ${r(m.fiber_g ?? null)}g · Ca ${m.calcium_mg == null ? "?" : r(m.calcium_mg)}mg · K ${m.vitamin_k_mcg == null ? "?" : r(m.vitamin_k_mcg)}µg`;
  return `${r(m.calories)} kcal · P ${r(m.protein_g)}g · C ${r(m.carbs_g)}g · F ${r(m.fat_g)}g${extra}`;
}

export async function daySummary(env: Env, userId: string, dateArg: string): Promise<string> {
  const zone = tz(env);
  const today = localDate(new Date(), zone);
  const arg = dateArg.trim().toLowerCase();
  const date = !arg || arg === "today" ? today : arg === "yesterday" ? addDays(today, -1) : arg;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "Use YYYY-MM-DD, 'today' or 'yesterday'.";
  const { start, end } = localDayRange(date, date, zone);
  const meals = await listMeals(env, userId, start, end);
  if (!meals.length) return `Nothing logged for ${date === today ? "today" : date}.`;
  const lines = meals.map((m) => `• ${new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(m.eaten_at))} **${m.title ?? "Meal"}**: ${macroLine(m)}`);
  return [`**${date === today ? "Today" : date}**`, ...lines, `**Total:** ${macroLine(totals(meals))}`].join("\n");
}
