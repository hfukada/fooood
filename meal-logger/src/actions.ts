// Write actions shared by the web API (src/index.ts) and the MCP server (src/mcp.ts), so both change data the same way.
import type { Env, User } from "./env";
import { type EstimateResult, estimateMeal, MAX_PHOTOS, type Photo } from "./estimate";
import { type Goals, InputError, NUTRIENTS, type Profile } from "./goals";
import { applyEstimate, type Editable, getMeal, insertMeal, type MealRow, rowToEstimate, type Source, updateMeal } from "./meals";
import { trySavePhotos } from "./photos";

const checkCount = (images: Photo[]) => {
  if (images.length > MAX_PHOTOS) throw new InputError(`At most ${MAX_PHOTOS} photos at a time`);
};

/** Photos and/or note -> Claude estimate -> saved row. Photos are also kept for display (see src/photos.ts). */
export async function logMeal(
  env: Env, userId: string,
  m: { images?: Photo[]; note: string | null; eatenAt: string; source: Source },
) {
  const images = m.images ?? [];
  if (!images.length && !m.note) throw new InputError("Add a photo or a note");
  checkCount(images);
  const estimate = await estimateMeal(env, { images, note: m.note ?? undefined, userId, eatenAt: m.eatenAt });
  const row = await insertMeal(env, { id: crypto.randomUUID(), userId, eatenAt: m.eatenAt, note: m.note, source: m.source }, estimate, `logged from ${m.source}`);
  await trySavePhotos(env, userId, row.id, images);
  return { row, notes: estimate.notes };
}

/** Logs a copy of an existing meal at eatenAt, with its numbers and items as they are (no Claude call, no photos). Null when not found. */
export async function copyMeal(env: Env, userId: string, mealId: string, eatenAt: string, source: Source) {
  const m = await getMeal(env, userId, mealId);
  if (!m) return null;
  const e = {
    title: m.title ?? "", calories: m.calories, protein_g: m.protein_g, carbs_g: m.carbs_g, fat_g: m.fat_g, fiber_g: m.fiber_g,
    calcium_mg: m.calcium_mg, vitamin_k_mcg: m.vitamin_k_mcg, items: m.items_json ? JSON.parse(m.items_json) : [],
    confidence: m.confidence, model: m.model ?? "copy",
  } as unknown as EstimateResult;
  return insertMeal(env, { id: crypto.randomUUID(), userId, eatenAt, note: m.note, source }, e, `copied from ${m.id}`);
}

/**
 * Re-estimates a meal from its previous estimate and note, plus a plain-language correction and/or photos of more food
 * from the same meal (which are added to it and kept with its photos). Null when not found.
 */
export async function reviseMeal(env: Env, userId: string, mealId: string, correction: string, source: Source, images: Photo[] = []) {
  const said = correction.trim();
  if (!said && !images.length) throw new InputError("Say what to change or add a photo");
  checkCount(images);
  const meal = await getMeal(env, userId, mealId);
  if (!meal) return null;
  const estimate = await estimateMeal(env, { note: meal.note ?? undefined, previous: rowToEstimate(meal), correction: said || undefined, images, userId });
  const reason = [images.length && `added ${images.length} photo${images.length > 1 ? "s" : ""}`, said && `revise: ${said}`].filter(Boolean).join("; ");
  const row = await applyEstimate(env, userId, meal.id, estimate, { reason, source });
  if (row) await trySavePhotos(env, userId, meal.id, images);
  return row && { row, notes: estimate.notes };
}

/** Validates a manual meal edit (any subset of title, note, eaten_at and the nutrient totals). Throws InputError. */
export function parseMealPatch(b: unknown) {
  if (!b || typeof b !== "object") throw new InputError("Expected an object");
  const o = b as Record<string, unknown>;
  const changes: Partial<Record<Editable, string | number | null>> = {};
  for (const k of NUTRIENTS) {
    if (!(k in o)) continue;
    if (o[k] === null) { changes[k] = null; continue; }
    const v = Number(o[k]);
    if (!isFinite(v) || v < 0 || v > 100000) throw new InputError(`${k} must be a number from 0 to 100000`);
    changes[k] = v;
  }
  for (const k of ["title", "note"] as const) {
    if (!(k in o)) continue;
    if (o[k] !== null && typeof o[k] !== "string") throw new InputError(`${k} must be text or null`);
    changes[k] = o[k] as string | null;
  }
  if ("eaten_at" in o) {
    const t = typeof o.eaten_at === "string" ? Date.parse(o.eaten_at) : NaN;
    if (isNaN(t)) throw new InputError("eaten_at must be an ISO date and time");
    changes.eaten_at = new Date(t).toISOString();
  }
  return { changes, numbersChanged: NUTRIENTS.some((k) => k in changes) };
}

/** Applies a manual edit. Marks the row model='manual' when numbers change. Null when not found. */
export async function patchMeal(env: Env, userId: string, mealId: string, body: unknown, source: Source): Promise<MealRow | null> {
  const { changes, numbersChanged } = parseMealPatch(body);
  return updateMeal(env, userId, mealId, changes, { reason: `edited from ${source}`, source, model: numbersChanged ? "manual" : undefined });
}

export async function saveSettings(env: Env, userId: string, profile: Profile, goals: Goals): Promise<User> {
  await env.DB.prepare("UPDATE users SET profile_json = ?, goals_json = ? WHERE id = ?")
    .bind(JSON.stringify(profile), JSON.stringify(goals), userId).run();
  return (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<User>())!;
}
