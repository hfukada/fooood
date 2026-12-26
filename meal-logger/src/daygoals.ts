// One-day goal changes (migrations/0010_day_goals.sql): a long-run day gets more calories and carbs, a rest day fewer.
// Two sources: automatic, from Garmin's daily active kcal (calories and carbs only), and set by hand through the MCP
// server or the API, which wins per nutrient. The web app shows them but has no control for them.
import type { Env, User } from "./env";
import { activity, garminDays } from "./garmin";
import { type Goals, InputError, type Nutrient, NUTRIENTS, type Range } from "./goals";
import { localDate } from "./time";

/** Per nutrient: a shift added to both ends of the user's range, or a range that replaces it for the day. */
export type DayChange = { shift: number } | Range;
export type DayChanges = Partial<Record<Nutrient, DayChange>>;

export interface DayGoals {
  date: string;
  /** The day's changes: the Garmin shift overlaid by what was set by hand. */
  changes: DayChanges;
  note: string | null;
  /** The ranges that apply that day: the user's goals with the changes applied. */
  goals: Goals;
  /** What was set by hand, or null. */
  manual: DayChanges | null;
  /** The automatic shift, when Garmin is linked and the watch was worn. */
  garmin?: GarminShift;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NOTE = 200;
const MAX_SHIFT = 100000;

export function checkDate(date: unknown): string {
  if (typeof date !== "string" || !DATE.test(date) || isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new InputError("date must be a real date, YYYY-MM-DD");
  }
  return date;
}

/**
 * Validates changes from a client. A nutrient set to null is kept as null: setDayGoals reads it as "drop this
 * nutrient's change". Throws InputError on a bad shift or range.
 */
export function parseDayChanges(input: unknown): Partial<Record<Nutrient, DayChange | null>> {
  if (!input || typeof input !== "object") throw new InputError("goals must be an object of nutrient changes");
  const o = input as Record<string, unknown>;
  const out: Partial<Record<Nutrient, DayChange | null>> = {};
  for (const k of NUTRIENTS) {
    if (!(k in o)) continue;
    const v = o[k];
    if (v === null) { out[k] = null; continue; }
    if (!v || typeof v !== "object") throw new InputError(`${k} must be {shift} or {min, max}`);
    const c = v as Record<string, unknown>;
    if ("shift" in c) {
      if ("min" in c || "max" in c) throw new InputError(`${k}: give shift or min/max, not both`);
      const s = Number(c.shift);
      if (c.shift === null || c.shift === "" || !isFinite(s) || Math.abs(s) > MAX_SHIFT) throw new InputError(`${k}: shift must be a number`);
      out[k] = { shift: s };
      continue;
    }
    const num = (x: unknown, which: string) => {
      if (x === null || x === undefined || x === "") return null;
      const n = Number(x);
      if (!isFinite(n) || n < 0) throw new InputError(`Bad ${which} for ${k}`);
      return n;
    };
    const min = num(c.min, "low"), max = num(c.max, "high");
    if (min !== null && max !== null && min > max) throw new InputError(`Low is above high for ${k}`);
    if (min === null && max === null) throw new InputError(`${k}: give a shift, a min or a max (null drops the change)`);
    out[k] = { min, max };
  }
  return out;
}

/** The user's goals with one day's changes applied. A shift moves both ends (not below 0) and does nothing without a goal to move. */
export function applyChanges(base: Goals, changes: DayChanges): Goals {
  const goals: Goals = { ...base };
  for (const k of NUTRIENTS) {
    const c = changes[k];
    if (!c) continue;
    if ("shift" in c) {
      const r = base[k];
      if (!r) continue;
      const move = (x: number | null) => (x == null ? null : Math.max(0, x + c.shift));
      goals[k] = { min: move(r.min), max: move(r.max) };
    } else {
      goals[k] = { min: c.min, max: c.max };
    }
  }
  return goals;
}

interface Row { date: string; goals_json: string; note: string | null }
const baseGoals = (u: User): Goals => (u.goals_json ? JSON.parse(u.goals_json) : {});

// ---------- Automatic shifts from Garmin ----------
/** Share of the day's difference from the average active burn that moves the calorie range, and the cap either way. */
export const AUTO_SHARE = 0.75;
export const AUTO_CAP_KCAL = 800;
const KCAL_PER_G_CARB = 4;

/**
 * Calories and carbs shift for a day from its Garmin active kcal against the recent average: 75% of the difference,
 * at most ±800 kcal; carbs carry the same energy (÷ 4). Today's burn is still growing, so today only shifts up.
 */
export function autoShift(activeKcal: number, baselineKcal: number, isToday: boolean): number {
  const raw = AUTO_SHARE * (activeKcal - baselineKcal);
  const kcal = Math.round(Math.max(-AUTO_CAP_KCAL, Math.min(AUTO_CAP_KCAL, isToday ? Math.max(0, raw) : raw)) / 10) * 10;
  return kcal === 0 ? 0 : kcal; // no -0
}
const autoChanges = (kcal: number): DayChanges =>
  kcal ? { calories: { shift: kcal }, carbs_g: { shift: Math.round(kcal / KCAL_PER_G_CARB / 5) * 5 } } : {};

export interface GarminShift { active_kcal: number; baseline_kcal: number; shift_kcal: number }

/**
 * Days with changes, oldest first; from/to (inclusive, YYYY-MM-DD) are optional. A day's changes are the automatic
 * Garmin shift (when linked, worn and there is an average to compare with) overlaid by what was set by hand, per nutrient.
 */
export async function listDayGoals(env: Env, user: User, timeZone: string, from?: string, to?: string): Promise<DayGoals[]> {
  const lo = from ? checkDate(from) : "0000-00-00", hi = to ? checkDate(to) : "9999-99-99";
  const today = localDate(new Date(), timeZone);
  const [{ results }, burn, baseline] = await Promise.all([
    env.DB.prepare("SELECT date, goals_json, note FROM day_goals WHERE user_id = ? AND date >= ? AND date <= ?").bind(user.id, lo, hi).all<Row>(),
    garminDays(env, user.id, lo, hi),
    activity(env, user.id, today),
  ]);
  const manual = new Map(results.map((r) => [r.date, r]));
  const base = baseGoals(user);
  const out: DayGoals[] = [];
  for (const date of [...new Set([...manual.keys(), ...burn.keys()])].sort()) {
    const m = manual.get(date), b = burn.get(date);
    const garmin = baseline && b?.worn && b.active_kcal != null && date <= today
      ? { active_kcal: b.active_kcal, baseline_kcal: baseline.active_kcal, shift_kcal: autoShift(b.active_kcal, baseline.active_kcal, date === today) }
      : undefined;
    const manualChanges = m ? (JSON.parse(m.goals_json) as DayChanges) : null;
    const changes = { ...(garmin && autoChanges(garmin.shift_kcal)), ...manualChanges };
    if (!Object.keys(changes).length) continue;
    out.push({ date, changes, note: m?.note ?? null, goals: applyChanges(base, changes), manual: manualChanges, ...(garmin && { garmin }) });
  }
  return out;
}

async function manualDay(env: Env, userId: string, date: string): Promise<Row | null> {
  return env.DB.prepare("SELECT date, goals_json, note FROM day_goals WHERE user_id = ? AND date = ?").bind(userId, checkDate(date)).first<Row>();
}

/**
 * Merges hand-set changes into a day: given nutrients replace that nutrient's change, null drops it, the rest stay.
 * note: undefined keeps it, null or "" clears it. A day left with no hand-set changes falls back to the automatic shift,
 * if any. Returns the day as listDayGoals shows it, or null when it now has no changes at all.
 */
export async function setDayGoals(env: Env, user: User, timeZone: string, date: string, input: unknown, note?: string | null): Promise<DayGoals | null> {
  checkDate(date);
  const parsed = parseDayChanges(input);
  if (note != null && typeof note !== "string") throw new InputError("note must be text");
  const trimmed = typeof note === "string" ? note.trim() : note;
  if (trimmed && trimmed.length > MAX_NOTE) throw new InputError(`Keep the note under ${MAX_NOTE} characters`);
  const old = await manualDay(env, user.id, date);
  const changes: DayChanges = { ...(old && JSON.parse(old.goals_json)) };
  for (const k of NUTRIENTS) {
    if (!(k in parsed)) continue;
    const c = parsed[k];
    if (c === null) delete changes[k]; else changes[k] = c!;
  }
  if (!Object.keys(changes).length) {
    await clearDayGoals(env, user.id, date);
  } else {
    const keptNote = trimmed === undefined ? old?.note ?? null : trimmed || null;
    await env.DB.prepare(
      `INSERT INTO day_goals (user_id, date, goals_json, note) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, date) DO UPDATE SET goals_json = excluded.goals_json, note = excluded.note,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(user.id, date, JSON.stringify(changes), keptNote).run();
  }
  return (await listDayGoals(env, user, timeZone, date, date))[0] ?? null;
}

export async function clearDayGoals(env: Env, userId: string, date: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM day_goals WHERE user_id = ? AND date = ?").bind(userId, checkDate(date)).run();
  return r.meta.changes > 0;
}
