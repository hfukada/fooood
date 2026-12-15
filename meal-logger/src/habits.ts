// Eating habits: short notes in the user's own words that every estimate takes into account (src/estimate.ts).
import type { Env } from "./env";
import { InputError } from "./goals";

export interface Habit { id: string; text: string }

export const MAX_HABITS = 30;
export const MAX_HABIT_LENGTH = 150;

export async function listHabits(env: Env, userId: string): Promise<Habit[]> {
  const { results } = await env.DB.prepare("SELECT id, text FROM habits WHERE user_id = ? ORDER BY created_at, id").bind(userId).all<Habit>();
  return results;
}

/** Validates and adds one habit. Throws InputError for empty, too long or too many. */
export async function addHabit(env: Env, userId: string, input: unknown): Promise<Habit> {
  const text = typeof input === "string" ? input.trim().replace(/\s+/g, " ") : "";
  if (!text) throw new InputError("Write the habit first");
  if (text.length > MAX_HABIT_LENGTH) throw new InputError(`Keep it under ${MAX_HABIT_LENGTH} characters`);
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM habits WHERE user_id = ?").bind(userId).first<number>("n");
  if ((n ?? 0) >= MAX_HABITS) throw new InputError(`At most ${MAX_HABITS} habits: remove one first`);
  const habit = { id: crypto.randomUUID(), text };
  await env.DB.prepare("INSERT INTO habits (id, user_id, text) VALUES (?, ?, ?)").bind(habit.id, userId, text).run();
  return habit;
}

export async function deleteHabit(env: Env, userId: string, id: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM habits WHERE id = ? AND user_id = ?").bind(id, userId).run();
  return r.meta.changes > 0;
}
