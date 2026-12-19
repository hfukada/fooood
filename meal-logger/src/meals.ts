// Meal data access shared by the web API and the Discord bot. Every query is scoped to a user id.
import type { Env } from "./env";
import { type EstimateResult, type PreviousEstimate, ROUND, type StoredItem } from "./estimate";
import { InputError, type Nutrient, NUTRIENTS } from "./goals";
import { findMyFoodByName, type MyFood, saveMyFood } from "./myfoods";

export interface MealRow {
  id: string;
  user_id: string;
  eaten_at: string;
  note: string | null;
  title: string | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  calcium_mg: number | null;
  vitamin_k_mcg: number | null;
  items_json: string | null;
  confidence: string | null;
  source: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export const EDITABLE = ["title", "note", "eaten_at", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "calcium_mg", "vitamin_k_mcg", "items_json", "confidence"] as const;
export type Editable = (typeof EDITABLE)[number];
export type Source = "web" | "discord" | "mcp";

const now = () => new Date().toISOString();

export function toApi(m: MealRow) {
  const { items_json, ...rest } = m;
  return { ...rest, items: items_json ? JSON.parse(items_json) : [] };
}

export async function getMeal(env: Env, userId: string, id: string) {
  return env.DB.prepare("SELECT * FROM meals WHERE id = ? AND user_id = ?").bind(id, userId).first<MealRow>();
}

/** Meals in [from, to), oldest first. */
export async function listMeals(env: Env, userId: string, from: string, to: string, limit = 500): Promise<MealRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ? ORDER BY eaten_at LIMIT ?")
    .bind(userId, from, to, limit)
    .all<MealRow>();
  return results;
}

/**
 * Meals to copy, the latest of each distinct title: first everything from the last `recentDays` days (leftovers, repeats)
 * at any time, newest first; then older meals from the last `days` days eaten between fromHour and toHour local time
 * (toHour may wrap past midnight), newest first. offsetMin: minutes the user's zone is ahead of UTC.
 */
export async function recentMealsAt(
  env: Env, userId: string,
  o: { fromHour: number; toHour: number; offsetMin: number; limit?: number; days?: number; recentDays?: number },
): Promise<MealRow[]> {
  const ago = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
  const since = ago(o.days ?? 90), recent = ago(o.recentDays ?? 3);
  const hour = "CAST(strftime('%H', eaten_at, ? || ' minutes') AS INTEGER)";
  const inSlot = o.fromHour <= o.toHour ? `${hour} >= ? AND ${hour} < ?` : `(${hour} >= ? OR ${hour} < ?)`;
  const off = String(o.offsetMin);
  const { results } = await env.DB.prepare(
    `SELECT * FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY lower(trim(coalesce(title, ''))) ORDER BY eaten_at DESC) AS rn
       FROM meals WHERE user_id = ? AND eaten_at >= ? AND (eaten_at >= ? OR ${inSlot})
     ) WHERE rn = 1 ORDER BY eaten_at < ?, eaten_at DESC LIMIT ?`,
  ).bind(userId, since, recent, off, o.fromHour, off, o.toHour, recent, o.limit ?? 10).all<MealRow & { rn?: number }>();
  return results.map(({ rn: _, ...m }) => m);
}

export async function insertMeal(
  env: Env,
  m: { id: string; userId: string; eatenAt: string; note: string | null; source: Source },
  e: EstimateResult,
  reason: string,
): Promise<MealRow> {
  const t = now();
  const row: MealRow = {
    id: m.id, user_id: m.userId, eaten_at: m.eatenAt, note: m.note, title: e.title,
    calories: e.calories, protein_g: e.protein_g, carbs_g: e.carbs_g, fat_g: e.fat_g, fiber_g: e.fiber_g,
    calcium_mg: e.calcium_mg, vitamin_k_mcg: e.vitamin_k_mcg,
    items_json: JSON.stringify(e.items), confidence: e.confidence, source: m.source, model: e.model, created_at: t, updated_at: t,
  };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO meals (id, user_id, eaten_at, note, title, calories, protein_g, carbs_g, fat_g, fiber_g, calcium_mg, vitamin_k_mcg, items_json, confidence, source, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(row.id, row.user_id, row.eaten_at, row.note, row.title, row.calories, row.protein_g, row.carbs_g,
      row.fat_g, row.fiber_g, row.calcium_mg, row.vitamin_k_mcg, row.items_json, row.confidence, row.source, row.model, row.created_at, row.updated_at),
    logEdit(env, row.id, row.user_id, "create", null, row, reason, m.source),
  ]);
  return row;
}

/**
 * Sets the given fields and records the change in meal_edits.
 * `model` replaces the row's model when given ("manual" for hand edits, the model id for re-estimates).
 */
export async function updateMeal(
  env: Env, userId: string, mealId: string,
  changes: Partial<Record<Editable, string | number | null>>,
  o: { reason: string; source: Source; model?: string },
): Promise<MealRow | null> {
  const before = await getMeal(env, userId, mealId);
  if (!before) return null;
  const keys = Object.keys(changes).filter((k): k is Editable => (EDITABLE as readonly string[]).includes(k));
  if (keys.length === 0) return before;
  const after = { ...before, ...Object.fromEntries(keys.map((k) => [k, changes[k]])), updated_at: now() } as MealRow;
  if (o.model !== undefined) after.model = o.model;
  const sets = [...keys.map((k) => `${k} = ?`), "model = ?", "updated_at = ?"].join(", ");
  await env.DB.batch([
    env.DB.prepare(`UPDATE meals SET ${sets} WHERE id = ? AND user_id = ?`)
      .bind(...keys.map((k) => after[k]), after.model, after.updated_at, mealId, userId),
    logEdit(env, mealId, userId, "update", before, after, o.reason, o.source),
  ]);
  return after;
}

/** Replaces a meal's numbers with a new estimate. */
export function applyEstimate(env: Env, userId: string, mealId: string, e: EstimateResult, o: { reason: string; source: Source }) {
  return updateMeal(env, userId, mealId, {
    title: e.title, calories: e.calories, protein_g: e.protein_g, carbs_g: e.carbs_g, fat_g: e.fat_g, fiber_g: e.fiber_g,
    calcium_mg: e.calcium_mg, vitamin_k_mcg: e.vitamin_k_mcg, items_json: JSON.stringify(e.items), confidence: e.confidence,
  }, { ...o, model: e.model });
}

export async function deleteMeal(env: Env, userId: string, mealId: string, o: { reason: string; source: Source }): Promise<MealRow | null> {
  const before = await getMeal(env, userId, mealId);
  if (!before) return null;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM meal_photos WHERE meal_id = ? AND user_id = ?").bind(mealId, userId),
    env.DB.prepare("DELETE FROM meals WHERE id = ? AND user_id = ?").bind(mealId, userId),
    logEdit(env, mealId, userId, "delete", before, null, o.reason, o.source),
  ]);
  return before;
}

function logEdit(env: Env, mealId: string, userId: string, action: string, before: unknown, after: unknown, reason: string, source: Source) {
  return env.DB.prepare("INSERT INTO meal_edits (meal_id, user_id, action, before_json, after_json, reason, source) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(mealId, userId, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, reason, source);
}

export function rowToEstimate(m: MealRow): PreviousEstimate {
  return {
    title: m.title ?? "",
    items: m.items_json ? JSON.parse(m.items_json) : [],
    calories: m.calories ?? 0,
    protein_g: m.protein_g ?? 0,
    carbs_g: m.carbs_g ?? 0,
    fat_g: m.fat_g ?? 0,
    fiber_g: m.fiber_g ?? 0,
    ...(m.calcium_mg != null && { calcium_mg: m.calcium_mg }),
    ...(m.vitamin_k_mcg != null && { vitamin_k_mcg: m.vitamin_k_mcg }),
    confidence: (m.confidence ?? "medium") as "low" | "medium" | "high",
  };
}

export function totals(meals: MealRow[]) {
  return meals.reduce((t, m) => ({
    calories: t.calories + (m.calories ?? 0), protein_g: t.protein_g + (m.protein_g ?? 0),
    carbs_g: t.carbs_g + (m.carbs_g ?? 0), fat_g: t.fat_g + (m.fat_g ?? 0), fiber_g: t.fiber_g + (m.fiber_g ?? 0),
    calcium_mg: t.calcium_mg + (m.calcium_mg ?? 0), vitamin_k_mcg: t.vitamin_k_mcg + (m.vitamin_k_mcg ?? 0),
  }), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0 });
}

/** Standard base64 for an ArrayBuffer without blowing the call stack on big photos. */
export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export interface ItemEdit extends Partial<Record<Nutrient, number | null>> {
  name: string;
  portion: string;
  /** How many units the item is now (the amount field). Used to link it to My foods. */
  units: number;
  /**
   * keep: still the same My foods entry, only the amount changed (my_food_units = units).
   * drop: numbers were typed by hand, so the item no longer follows its library entry.
   * save: also save to My foods: per-unit values = item values / units, under `my_food_unit`. Updates the entry with the same name if there is one.
   */
  library: "keep" | "drop" | "save";
  my_food_unit?: string;
}

/** Validates an item edit from the client. Blank nutrients (null) leave that field as it was. Throws InputError. */
export function parseItemEdit(b: unknown): ItemEdit {
  if (!b || typeof b !== "object") throw new InputError("Expected an object");
  const o = b as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!name) throw new InputError("name is required");
  const portion = typeof o.portion === "string" ? o.portion.trim() : "";
  const units = Number(o.units);
  if (!(units > 0) || units > 10000) throw new InputError("Amount must be more than 0");
  const library = o.library as ItemEdit["library"];
  if (!["keep", "drop", "save"].includes(library)) throw new InputError("library must be keep, drop or save");
  const my_food_unit = typeof o.my_food_unit === "string" ? o.my_food_unit.trim() : "";
  if (library === "save" && !my_food_unit) throw new InputError("Say what one unit is to save it to My foods");
  const nums = Object.fromEntries(NUTRIENTS.map((k) => {
    if (o[k] === null || o[k] === undefined || o[k] === "") return [k, null];
    const v = Number(o[k]);
    if (!isFinite(v) || v < 0 || v > 100000) throw new InputError(`${k} must be a number from 0 to 100000`);
    return [k, v];
  }));
  return { name, portion, units, library, my_food_unit, ...nums };
}

/**
 * Replaces one item of a meal with hand-edited values, moves the meal totals by the item's change and marks the meal manual.
 * Totals move by the difference (not re-summed) so meals whose older items lack some nutrients keep their totals.
 */
export async function editItem(env: Env, userId: string, mealId: string, index: number, e: ItemEdit, categories: string[], source: Source) {
  const meal = await getMeal(env, userId, mealId);
  if (!meal) return null;
  const items: StoredItem[] = meal.items_json ? JSON.parse(meal.items_json) : [];
  const old = items[index];
  if (!old) return null;

  const { my_food_id: oldId, my_food_units: _u, ...rest } = old;
  const item: StoredItem = { ...rest, name: e.name, portion: e.portion };
  for (const k of NUTRIENTS) if (e[k] != null) item[k] = ROUND[k](e[k]!);

  let saved: MyFood | null = null;
  if (e.library === "save") {
    const existing = await findMyFoodByName(env, userId, e.name);
    const perUnit = Object.fromEntries(NUTRIENTS.map((k) => [k, Math.round(((item[k] ?? 0) / e.units) * 100) / 100])) as Record<Nutrient, number>;
    const category = existing?.category ?? (old.category && categories.includes(old.category) ? old.category : "other");
    saved = await saveMyFood(env, userId, {
      name: existing?.name ?? e.name, aliases: existing?.aliases ?? "", unit: e.my_food_unit!,
      food: existing?.food ?? (old.food || e.name.toLowerCase()), category, ...perUnit,
    }, existing?.id);
    Object.assign(item, { my_food_id: saved!.id, my_food_units: e.units });
  } else if (e.library === "keep" && oldId) {
    Object.assign(item, { my_food_id: oldId, my_food_units: e.units });
  }
  items[index] = item;

  const changes: Partial<Record<Editable, string | number | null>> = { items_json: JSON.stringify(items) };
  for (const k of NUTRIENTS) {
    const delta = (item[k] ?? 0) - (old[k] ?? 0);
    if (delta) changes[k] = ROUND[k](Math.max(0, (meal[k] ?? 0) + delta));
  }
  const row = await updateMeal(env, userId, mealId, changes, { reason: `edited item: ${old.name}`, source, model: "manual" });
  return row && { row, saved };
}
