// Logs a web meal at most once per submission key. The browser sends the same key when the person taps "Log meal" again
// after a dropped connection: a finished submission returns its meal, one still estimating is waited on, and only a
// failed or abandoned one runs again.
import type { Env } from "./env";
import { InputError } from "./goals";

/** A claim this old with no meal is treated as abandoned (the request died mid-estimate), so a retry may run it again. */
const STALE_MS = 3 * 60_000;
/** How long a retry waits on a submission that is still estimating before answering "still working". */
const WAIT_MS = 60_000;
const POLL_MS = 1000;

export const validKey = (k: unknown): k is string => typeof k === "string" && /^[A-Za-z0-9-]{8,64}$/.test(k);

type Claim = { meal_id: string | null; created_at: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `log` once for (userId, key) and returns its meal id with whether this call created it.
 * Throws InputError when the same submission is still estimating after WAIT_MS.
 */
export async function logOnce(env: Env, userId: string, key: string, log: () => Promise<string>): Promise<{ mealId: string; created: boolean }> {
  const stale = new Date(Date.now() - STALE_MS).toISOString();
  // Claim the key, or take over an abandoned claim. changes = 1 means this call runs the estimate.
  const claim = await env.DB.prepare(
    `INSERT INTO meal_submissions (user_id, key) VALUES (?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET created_at = excluded.created_at
       WHERE meal_submissions.meal_id IS NULL AND meal_submissions.created_at < ?`,
  ).bind(userId, key, stale).run();
  if (claim.meta.changes) {
    try {
      const mealId = await log();
      await env.DB.prepare("UPDATE meal_submissions SET meal_id = ? WHERE user_id = ? AND key = ?").bind(mealId, userId, key).run();
      return { mealId, created: true };
    } catch (e) {
      await env.DB.prepare("DELETE FROM meal_submissions WHERE user_id = ? AND key = ?").bind(userId, key).run();
      throw e;
    }
  }
  // Someone else holds the claim: wait for its meal.
  for (const end = Date.now() + WAIT_MS; ;) {
    const row = await env.DB.prepare("SELECT meal_id, created_at FROM meal_submissions WHERE user_id = ? AND key = ?").bind(userId, key).first<Claim>();
    if (row?.meal_id) return { mealId: row.meal_id, created: false };
    if (!row) return logOnce(env, userId, key, log); // it failed and was released: run it here
    if (Date.now() >= end) throw new InputError("This meal is still being estimated. Wait a moment and tap Log meal again.");
    await sleep(POLL_MS);
  }
}

export async function purgeOldSubmissions(env: Env, now = new Date()): Promise<number> {
  const r = await env.DB.prepare("DELETE FROM meal_submissions WHERE created_at < ?").bind(new Date(now.getTime() - 86400000).toISOString()).run();
  return r.meta.changes ?? 0;
}
