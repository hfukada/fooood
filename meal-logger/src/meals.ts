import type { Env } from "./env";
import type { EstimateResult } from "./estimate";

export interface MealRow {
  id: string;
  user_id: string;
  eaten_at: string;
  photo_key: string | null;
  note: string | null;
  title: string | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  items_json: string | null;
  confidence: string | null;
  source: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

export function toApi(m: MealRow) {
  const { items_json, photo_key, ...rest } = m;
  return {
    ...rest,
    items: items_json ? JSON.parse(items_json) : [],
    photo_url: photo_key ? `/api/meals/${m.id}/photo` : null,
  };
}

export async function getMeal(env: Env, userId: string, id: string) {
  return env.DB.prepare("SELECT * FROM meals WHERE id = ? AND user_id = ?").bind(id, userId).first<MealRow>();
}

export async function insertMeal(
  env: Env,
  m: { id: string; userId: string; eatenAt: string; photoKey: string | null; note: string | null; source: string },
  e: EstimateResult,
) {
  await env.DB.prepare(
    `INSERT INTO meals (id, user_id, eaten_at, photo_key, note, title, calories, protein_g, carbs_g, fat_g, fiber_g, items_json, confidence, source, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(m.id, m.userId, m.eatenAt, m.photoKey, m.note, e.title, e.calories, e.protein_g, e.carbs_g, e.fat_g, e.fiber_g, JSON.stringify(e.items), e.confidence, m.source, e.model)
    .run();
}

export async function applyEstimate(env: Env, id: string, e: EstimateResult) {
  await env.DB.prepare(
    `UPDATE meals SET title=?, calories=?, protein_g=?, carbs_g=?, fat_g=?, fiber_g=?, items_json=?, confidence=?, model=?,
       updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`,
  )
    .bind(e.title, e.calories, e.protein_g, e.carbs_g, e.fat_g, e.fiber_g, JSON.stringify(e.items), e.confidence, e.model, id)
    .run();
}

export function rowToEstimate(m: MealRow) {
  return {
    title: m.title ?? "",
    items: m.items_json ? JSON.parse(m.items_json) : [],
    calories: m.calories ?? 0,
    protein_g: m.protein_g ?? 0,
    carbs_g: m.carbs_g ?? 0,
    fat_g: m.fat_g ?? 0,
    fiber_g: m.fiber_g ?? 0,
    confidence: (m.confidence ?? "medium") as "low" | "medium" | "high",
  };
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
