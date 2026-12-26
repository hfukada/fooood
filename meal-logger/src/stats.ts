// Per-user stats over local dates, for the MCP server (src/mcp.ts). Dates are YYYY-MM-DD in the TIMEZONE zone.
import type { Env, User } from "./env";
import { type Goals, InputError, type Nutrient, NUTRIENTS } from "./goals";
import { listMeals, type MealRow } from "./meals";
import { localDate, localDateTime, localDayRange } from "./time";

/** Longest range one call may cover. */
export const MAX_DAYS = 366;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates local dates `from..to` (inclusive) and returns their UTC bounds. Throws InputError. */
export function dayRange(from: string, to: string, timeZone: string) {
  if (!DATE.test(from) || !DATE.test(to)) throw new InputError("from and to must be YYYY-MM-DD");
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (!(days >= 1)) throw new InputError("from must be on or before to");
  if (days > MAX_DAYS) throw new InputError(`A range covers at most ${MAX_DAYS} days`);
  return localDayRange(from, to, timeZone);
}

const round1 = (n: number) => Math.round(n * 10) / 10;
type Totals = Record<Nutrient, number>;
const zero = (): Totals => Object.fromEntries(NUTRIENTS.map((k) => [k, 0])) as Totals;

export interface Day extends Totals {
  date: string;
  meals: number;
}

/** Totals per local date for days with at least one meal, oldest first. */
export async function dailyTotals(env: Env, userId: string, from: string, to: string, timeZone: string): Promise<Day[]> {
  const { start, end } = dayRange(from, to, timeZone);
  const meals = await listMeals(env, userId, start, end, 20000);
  const days = new Map<string, Day>();
  for (const m of meals) {
    const date = localDate(new Date(m.eaten_at), timeZone);
    const d = days.get(date) ?? { date, meals: 0, ...zero() };
    d.meals++;
    for (const k of NUTRIENTS) d[k] += m[k] ?? 0;
    days.set(date, d);
  }
  return [...days.values()].map((d) => ({ ...d, ...(Object.fromEntries(NUTRIENTS.map((k) => [k, round1(d[k])])) as Totals) }));
}

/**
 * Totals, averages per logged day, and how many logged days fell below, within or above each goal range.
 * byDate holds the ranges for days with one-day changes (src/daygoals.ts); other days are judged against `goals`.
 */
export function summarize(days: Day[], goals: Goals, byDate: Map<string, Goals> = new Map()) {
  const total = zero();
  for (const d of days) for (const k of NUTRIENTS) total[k] += d[k];
  const n = days.length;
  const nutrients = Object.fromEntries(NUTRIENTS.map((k) => {
    const count = { below: 0, within: 0, above: 0, adjusted_days: 0 };
    let judged = false;
    for (const d of days) {
      const day = byDate.get(d.date);
      const g = (day ?? goals)[k];
      if (day && JSON.stringify(g) !== JSON.stringify(goals[k])) count.adjusted_days++;
      if (!g) continue;
      judged = true;
      if (g.min != null && d[k] < g.min) count.below++;
      else if (g.max != null && d[k] > g.max) count.above++;
      else count.within++;
    }
    return [k, {
      total: round1(total[k]),
      avg_per_logged_day: n ? round1(total[k] / n) : null,
      ...((goals[k] || judged) && { goal: goals[k] ?? null, ...count }),
    }];
  }));
  return { days_logged: n, meals: days.reduce((s, d) => s + d.meals, 0), nutrients };
}

/** One meal as agents see it: the time also shown in the local zone, items parsed (an item's index is its position). */
export const mealView = (m: MealRow, timeZone: string) => ({
  id: m.id,
  eaten_at: m.eaten_at,
  local_time: localDateTime(new Date(m.eaten_at), timeZone),
  title: m.title,
  note: m.note,
  ...Object.fromEntries(NUTRIENTS.map((k) => [k, m[k]])),
  confidence: m.confidence,
  items: m.items_json ? JSON.parse(m.items_json) : [],
});

/** Meals with their items, oldest first. */
export async function mealsInRange(env: Env, userId: string, from: string, to: string, limit: number, timeZone: string) {
  const { start, end } = dayRange(from, to, timeZone);
  return (await listMeals(env, userId, start, end, limit)).map((m) => mealView(m, timeZone));
}

export const userGoals = (u: User): Goals => (u.goals_json ? JSON.parse(u.goals_json) : {});
