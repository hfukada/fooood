// Write actions shared by the web API (src/index.ts) and the MCP server (src/mcp.ts), so both change data the same way.
import type { Env, User } from "./env";
import { estimateMeal, type ImageType } from "./estimate";
import { type Goals, InputError, NUTRIENTS, type Profile } from "./goals";
import { applyEstimate, type Editable, getMeal, insertMeal, type MealRow, rowToEstimate, type Source, updateMeal } from "./meals";

/** Photo and/or note -> Claude estimate -> saved row. The photo is used for the estimate only, not stored. */
export async function logMeal(
  env: Env, userId: string,
  m: { imageBase64?: string; mediaType?: ImageType; note: string | null; eatenAt: string; source: Source },
) {
  if (!m.imageBase64 && !m.note) throw new InputError("Add a photo or a note");
  const estimate = await estimateMeal(env, { imageBase64: m.imageBase64, mediaType: m.mediaType, note: m.note ?? undefined, userId });
  const row = await insertMeal(env, { id: crypto.randomUUID(), userId, eatenAt: m.eatenAt, note: m.note, source: m.source }, estimate, `logged from ${m.source}`);
  return { row, notes: estimate.notes };
}

/** Re-estimates a meal from a plain-language correction, starting from its previous estimate and note. Null when not found. */
export async function reviseMeal(env: Env, userId: string, mealId: string, correction: string, source: Source) {
  const meal = await getMeal(env, userId, mealId);
  if (!meal) return null;
  const said = correction.trim();
  if (!said) throw new InputError("Say what to change");
  const estimate = await estimateMeal(env, { note: meal.note ?? undefined, previous: rowToEstimate(meal), correction: said, userId });
  const row = await applyEstimate(env, userId, meal.id, estimate, { reason: `revise: ${said}`, source });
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
