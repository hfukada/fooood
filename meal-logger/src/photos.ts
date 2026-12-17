// Meal photos kept for display: the same compressed copies sent to Claude, stored in D1 for PHOTO_DAYS.
import type { Env } from "./env";
import type { Photo } from "./estimate";

/** Days a photo is kept; the daily cron deletes older ones. Meals and their estimates stay. */
export const PHOTO_DAYS = 7;
/** Larger photos are used for the estimate but not stored (D1 caps a value at 2 MB; the browser sends ~150 KB). */
export const MAX_STORED_BYTES = 800 * 1024;

const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));

/** Stores the photos that fit under MAX_STORED_BYTES. Returns how many were stored. */
export async function savePhotos(env: Env, userId: string, mealId: string, photos: Photo[]): Promise<number> {
  const rows = photos.map((p) => ({ ...p, bytes: fromBase64(p.base64) })).filter((p) => p.bytes.byteLength <= MAX_STORED_BYTES);
  if (!rows.length) return 0;
  const t = new Date().toISOString();
  await env.DB.batch(rows.map((p, i) =>
    env.DB.prepare("INSERT INTO meal_photos (id, meal_id, user_id, seq, mime, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), mealId, userId, i, p.mediaType, p.bytes, t)));
  return rows.length;
}

/** Like savePhotos, but a failure is logged instead of thrown: the meal is already saved and matters more. */
export async function trySavePhotos(env: Env, userId: string, mealId: string, photos: Photo[]): Promise<void> {
  if (!photos.length) return;
  try {
    await savePhotos(env, userId, mealId, photos);
  } catch (e) {
    console.error("could not store meal photos", e);
  }
}

/** Photo ids per meal, oldest first, for the given meals of one user. */
export async function photoIds(env: Env, userId: string, mealIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  // Chunked to stay under D1's 100 bound parameters per query.
  for (let i = 0; i < mealIds.length; i += 90) {
    const chunk = mealIds.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT id, meal_id FROM meal_photos WHERE user_id = ? AND meal_id IN (${chunk.map(() => "?").join(",")}) ORDER BY created_at, seq`,
    ).bind(userId, ...chunk).all<{ id: string; meal_id: string }>();
    for (const r of results) out.set(r.meal_id, [...(out.get(r.meal_id) ?? []), r.id]);
  }
  return out;
}

/** One photo's bytes, scoped to the user. */
export async function getPhoto(env: Env, userId: string, id: string): Promise<{ mime: string; data: ArrayBuffer } | null> {
  const r = await env.DB.prepare("SELECT mime, data FROM meal_photos WHERE id = ? AND user_id = ?").bind(id, userId)
    .first<{ mime: string; data: ArrayBuffer | number[] }>();
  return r && { mime: r.mime, data: new Uint8Array(r.data).buffer as ArrayBuffer };
}

/** Deletes photos older than PHOTO_DAYS. Returns how many were deleted. */
export async function purgeOldPhotos(env: Env, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PHOTO_DAYS * 86_400_000).toISOString();
  const r = await env.DB.prepare("DELETE FROM meal_photos WHERE created_at < ?").bind(cutoff).run();
  return r.meta.changes ?? 0;
}
