// "My foods": each user's library of foods they eat often, with exact nutrition per unit.
// Estimates are given the library (src/estimate.ts); applyMyFoods then makes matched items use these numbers exactly.
import type { Env } from "./env";
import { InputError, type Nutrient, NUTRIENTS } from "./goals";

export interface MyFood extends Record<Nutrient, number> {
  id: string;
  name: string;
  /** Comma-separated other names. */
  aliases: string;
  /** What one unit is, e.g. "1 slice (6-slice loaf)". */
  unit: string;
  food: string;
  category: string;
}
type MyFoodInput = Omit<MyFood, "id">;

const COLS = ["name", "aliases", "unit", "food", "category", ...NUTRIENTS] as const;

export async function listMyFoods(env: Env, userId: string): Promise<MyFood[]> {
  const { results } = await env.DB.prepare(`SELECT id, ${COLS.join(", ")} FROM my_foods WHERE user_id = ? ORDER BY name COLLATE NOCASE`)
    .bind(userId).all<MyFood>();
  return results;
}

/** Validates an entry from the client. Throws InputError. */
export function parseMyFood(b: unknown, categories: string[]): MyFoodInput {
  if (!b || typeof b !== "object") throw new InputError("Expected an object");
  const o = b as Record<string, unknown>;
  const text = (k: string, required = true) => {
    const v = typeof o[k] === "string" ? (o[k] as string).trim() : "";
    if (required && !v) throw new InputError(`${k} is required`);
    if (v.length > 200) throw new InputError(`${k} is too long`);
    return v;
  };
  const name = text("name");
  const unit = text("unit");
  const aliases = text("aliases", false).split(",").map((s) => s.trim()).filter(Boolean).join(", ");
  const food = (text("food", false) || name).toLowerCase();
  const category = text("category", false) || "other";
  if (!categories.includes(category)) throw new InputError(`category must be one of ${categories.join(", ")}`);
  const nums = Object.fromEntries(NUTRIENTS.map((k) => {
    const v = o[k] === "" || o[k] == null ? 0 : Number(o[k]);
    if (!isFinite(v) || v < 0 || v > 10000) throw new InputError(`${k} must be a number from 0 to 10000`);
    return [k, v];
  })) as Record<Nutrient, number>;
  return { name, aliases, unit, food, category, ...nums };
}

const isUniqueError = (e: unknown) => /UNIQUE/i.test(String((e as Error)?.message));

export async function saveMyFood(env: Env, userId: string, f: MyFoodInput, id?: string): Promise<MyFood | null> {
  const vals = COLS.map((k) => f[k]);
  try {
    if (id) {
      const r = await env.DB.prepare(`UPDATE my_foods SET ${COLS.map((k) => `${k} = ?`).join(", ")}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND user_id = ?`)
        .bind(...vals, id, userId).run();
      if (!r.meta.changes) return null;
    } else {
      id = crypto.randomUUID();
      await env.DB.prepare(`INSERT INTO my_foods (id, user_id, ${COLS.join(", ")}) VALUES (?, ?, ${COLS.map(() => "?").join(", ")})`)
        .bind(id, userId, ...vals).run();
    }
  } catch (e) {
    if (isUniqueError(e)) throw new InputError(`You already have a food named “${f.name}”`);
    throw e;
  }
  return { id, ...f };
}

export async function findMyFoodByName(env: Env, userId: string, name: string): Promise<MyFood | null> {
  return env.DB.prepare(`SELECT id, ${COLS.join(", ")} FROM my_foods WHERE user_id = ? AND name = ? COLLATE NOCASE`)
    .bind(userId, name.trim()).first<MyFood>();
}

export async function deleteMyFood(env: Env, userId: string, id: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM my_foods WHERE id = ? AND user_id = ?").bind(id, userId).run();
  return r.meta.changes > 0;
}

/** The library as the estimator sees it: compact, one entry per food. */
export const libraryForPrompt = (foods: MyFood[]) =>
  foods.map(({ id, name, aliases, unit, calories, protein_g, carbs_g, fat_g }) => ({ id, name, aliases, unit, per_unit: { calories, protein_g, carbs_g, fat_g } }));

type LibraryItem = Partial<Record<Nutrient, number>> & { food?: string; category?: string; my_food_id?: string; my_food_units?: number };

/**
 * Items Claude matched to a library entry get that entry's food, category and per-unit nutrients x units.
 * Unmatched items (or ids not in the library) lose the my_food fields, so stored items only carry them when they mean something.
 */
export function applyMyFoods<T extends LibraryItem>(items: T[], foods: MyFood[]): T[] {
  const byId = new Map(foods.map((f) => [f.id, f]));
  return items.map((item) => {
    const { my_food_id, my_food_units, ...rest } = item;
    const f = my_food_id ? byId.get(my_food_id) : undefined;
    const units = Number(my_food_units);
    if (!f || !(units > 0)) return rest as T;
    const nums = Object.fromEntries(NUTRIENTS.map((k) => [k, f[k] * units]));
    return { ...rest, ...nums, food: f.food, category: f.category, my_food_id: f.id, my_food_units: units } as T;
  });
}
