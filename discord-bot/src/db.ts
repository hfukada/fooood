// Data access. Every query is scoped to a user id resolved from the Discord user.
import type { Env } from "./env";

export interface MealItem { name: string; portion: string; calories: number; protein_g: number; carbs_g: number; fat_g: number }

export interface Meal {
  id: string;
  user_id: string;
  eaten_at: string;
  photo_key: string | null;
  note: string | null;
  title: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number | null;
  items_json: string;
  confidence: string | null;
  source: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export const EDITABLE = ["title", "eaten_at", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "items_json", "note", "confidence"] as const;
export type Editable = (typeof EDITABLE)[number];

const now = () => new Date().toISOString();

/** Parse DISCORD_USER_MAP into discordId -> lowercased email. */
export function parseUserMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of (raw || "").split(",")) {
    const [id, email] = pair.split(":").map((s) => s?.trim());
    if (id && email) map.set(id, email.toLowerCase());
  }
  return map;
}

/**
 * Find the app user for a Discord account, creating the row if they have not
 * signed in to the web app yet (the web app finds it later by email).
 */
export async function resolveUser(env: Env, discordId: string): Promise<{ id: string; email: string } | null> {
  const email = parseUserMap(env.DISCORD_USER_MAP).get(discordId);
  if (!email) return null;
  const found = await env.DB.prepare("SELECT id, email FROM users WHERE email = ?").bind(email).first<{ id: string; email: string }>();
  if (found) return found;
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT(email) DO NOTHING").bind(id, email).run();
  return env.DB.prepare("SELECT id, email FROM users WHERE email = ?").bind(email).first<{ id: string; email: string }>();
}

export async function insertMeal(env: Env, m: Omit<Meal, "created_at" | "updated_at">, reason: string): Promise<Meal> {
  const t = now();
  const meal: Meal = { ...m, created_at: t, updated_at: t };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO meals (id, user_id, eaten_at, photo_key, note, title, calories, protein_g, carbs_g, fat_g, fiber_g, items_json, confidence, source, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(meal.id, meal.user_id, meal.eaten_at, meal.photo_key, meal.note, meal.title, meal.calories, meal.protein_g, meal.carbs_g,
      meal.fat_g, meal.fiber_g, meal.items_json, meal.confidence, meal.source, meal.model, meal.created_at, meal.updated_at),
    logEdit(env, meal.id, meal.user_id, "create", null, meal, reason),
  ]);
  return meal;
}

export async function getMeal(env: Env, userId: string, mealId: string): Promise<Meal | null> {
  return env.DB.prepare("SELECT * FROM meals WHERE id = ? AND user_id = ?").bind(mealId, userId).first<Meal>();
}

export async function listMeals(env: Env, userId: string, startIso: string, endIso: string, limit = 50): Promise<Meal[]> {
  const r = await env.DB.prepare("SELECT * FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? ORDER BY eaten_at LIMIT ?")
    .bind(userId, startIso, endIso, limit).all<Meal>();
  return r.results;
}

export async function recentMeals(env: Env, userId: string, limit = 5): Promise<Meal[]> {
  const r = await env.DB.prepare("SELECT * FROM meals WHERE user_id = ? ORDER BY eaten_at DESC LIMIT ?").bind(userId, limit).all<Meal>();
  return r.results;
}

export async function updateMeal(env: Env, userId: string, mealId: string, changes: Partial<Record<Editable, string | number | null>>, reason: string, modelId: string): Promise<Meal | null> {
  const before = await getMeal(env, userId, mealId);
  if (!before) return null;
  const keys = Object.keys(changes).filter((k): k is Editable => (EDITABLE as readonly string[]).includes(k));
  if (keys.length === 0) return before;
  const after: Meal = { ...before, ...Object.fromEntries(keys.map((k) => [k, changes[k]])), model: modelId, updated_at: now() } as Meal;
  const sets = [...keys.map((k) => `${k} = ?`), "model = ?", "updated_at = ?"].join(", ");
  await env.DB.batch([
    env.DB.prepare(`UPDATE meals SET ${sets} WHERE id = ? AND user_id = ?`)
      .bind(...keys.map((k) => after[k]), after.model, after.updated_at, mealId, userId),
    logEdit(env, mealId, userId, "update", before, after, reason),
  ]);
  return after;
}

export async function deleteMeal(env: Env, userId: string, mealId: string, reason: string): Promise<Meal | null> {
  const before = await getMeal(env, userId, mealId);
  if (!before) return null;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM meals WHERE id = ? AND user_id = ?").bind(mealId, userId),
    logEdit(env, mealId, userId, "delete", before, null, reason),
  ]);
  if (before.photo_key) await env.PHOTOS.delete(before.photo_key);
  return before;
}

function logEdit(env: Env, mealId: string, userId: string, action: string, before: unknown, after: unknown, reason: string) {
  return env.DB.prepare("INSERT INTO meal_edits (meal_id, user_id, action, before_json, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(mealId, userId, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, reason);
}

// Chat history for /ask. Plain text only; trimmed to the most recent turns.
const HISTORY_TURNS = 20;

export async function loadChat(env: Env, userId: string): Promise<{ role: "user" | "assistant"; content: string }[]> {
  const r = await env.DB.prepare("SELECT role, content FROM discord_chat WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, HISTORY_TURNS).all<{ role: "user" | "assistant"; content: string }>();
  const rows = r.results.reverse();
  while (rows.length && rows[0].role !== "user") rows.shift(); // must start with a user turn
  return rows;
}

export async function appendChat(env: Env, userId: string, user: string, assistant: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO discord_chat (user_id, role, content) VALUES (?, 'user', ?)").bind(userId, user),
    env.DB.prepare("INSERT INTO discord_chat (user_id, role, content) VALUES (?, 'assistant', ?)").bind(userId, assistant),
    env.DB.prepare("DELETE FROM discord_chat WHERE user_id = ? AND id NOT IN (SELECT id FROM discord_chat WHERE user_id = ? ORDER BY id DESC LIMIT 200)").bind(userId, userId),
  ]);
}

export async function clearChat(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM discord_chat WHERE user_id = ?").bind(userId).run();
}

export function totals(meals: Meal[]) {
  return meals.reduce((t, m) => ({
    calories: t.calories + m.calories, protein_g: t.protein_g + m.protein_g,
    carbs_g: t.carbs_g + m.carbs_g, fat_g: t.fat_g + m.fat_g, fiber_g: t.fiber_g + (m.fiber_g ?? 0),
  }), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0 });
}
