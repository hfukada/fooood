// Food categories and "which foods contribute what" queries over items_json, shared by the web API and the Discord bot.
import type { Env } from "./env";
import { InputError, type Nutrient, NUTRIENTS } from "./goals";

export interface Category { slug: string; label: string }

export async function loadCategories(env: Env): Promise<Category[]> {
  const { results } = await env.DB.prepare("SELECT slug, label FROM food_categories ORDER BY sort").all<Category>();
  if (results.length === 0) throw new Error("No food categories in D1. Apply the migrations (npm run db:migrate).");
  return results;
}

export const GROUPS = ["food", "category"] as const;
export type Group = (typeof GROUPS)[number];
/** Items saved before categories existed. */
const UNCATEGORIZED = "uncategorized";

export interface FoodQuery {
  /** UTC ISO bounds, [from, to). */
  from: string;
  to: string;
  nutrient: Nutrient;
  group: Group;
  /** Matches the generic food name or the item name, case-insensitive. Empty for no filter. */
  search: string;
  limit: number;
}

/** Validates query input from the web API or the bot. Throws InputError. */
export function parseFoodQuery(q: { from?: unknown; to?: unknown; nutrient?: unknown; group?: unknown; search?: unknown; limit?: unknown }): FoodQuery {
  if (typeof q.from !== "string" || typeof q.to !== "string" || !q.from || !q.to) throw new InputError("from and to are required");
  const nutrient = (q.nutrient ?? "calories") as Nutrient;
  if (!NUTRIENTS.includes(nutrient)) throw new InputError(`nutrient must be one of ${NUTRIENTS.join(", ")}`);
  const group = (q.group ?? "food") as Group;
  if (!GROUPS.includes(group)) throw new InputError("group must be food or category");
  const limit = q.limit === undefined || q.limit === "" ? 10 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new InputError("limit must be 1 to 50");
  return { from: q.from, to: q.to, nutrient, group, search: typeof q.search === "string" ? q.search.trim().toLowerCase() : "", limit };
}

const share = (v: number | null, total: number | null) => (v == null || !total ? null : Math.round((v / total) * 1000) / 10);

/**
 * Top contributors of one nutrient over a time range, grouped by generic food name or by category.
 * Shares are of the nutrient summed over all items in the range. Items without a value for the nutrient
 * (logged before per-item details, not yet backfilled) count as missing, not zero.
 */
export async function foodStats(env: Env, userId: string, q: FoodQuery) {
  // One row per item. The nutrient comes from a whitelist, so binding its JSON path is enough.
  const items = `SELECT m.id AS meal_id,
      COALESCE(json_extract(j.value, '$.food'), lower(trim(json_extract(j.value, '$.name')))) AS food,
      COALESCE(json_extract(j.value, '$.category'), '${UNCATEGORIZED}') AS category,
      lower(json_extract(j.value, '$.name')) AS name,
      json_extract(j.value, ?) AS v
    FROM meals m, json_each(m.items_json) j
    WHERE m.user_id = ? AND m.eaten_at >= ? AND m.eaten_at < ?`;
  const base = [`$.${q.nutrient}`, userId, q.from, q.to];
  const like = `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const filter = q.search ? `WHERE (food LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')` : "";
  const filterArgs = q.search ? [like, like] : [];
  const col = q.group === "food" ? "food" : "category";

  const [all, top, matched, cats] = await Promise.all([
    env.DB.prepare(`SELECT ROUND(SUM(v), 1) AS total, COUNT(*) AS items, COALESCE(SUM(v IS NULL), 0) AS missing FROM (${items})`)
      .bind(...base).first<{ total: number | null; items: number; missing: number }>(),
    env.DB.prepare(`SELECT ${col} AS key, MAX(category) AS category, COUNT(*) AS items, COUNT(DISTINCT meal_id) AS meals, ROUND(SUM(v), 1) AS value
        FROM (${items}) ${filter} GROUP BY key ORDER BY value DESC, items DESC LIMIT ?`)
      .bind(...base, ...filterArgs, q.limit).all<{ key: string; category: string; items: number; meals: number; value: number | null }>(),
    q.search
      ? env.DB.prepare(`SELECT ROUND(SUM(v), 1) AS value, COUNT(*) AS items, COUNT(DISTINCT meal_id) AS meals FROM (${items}) ${filter}`)
        .bind(...base, ...filterArgs).first<{ value: number | null; items: number; meals: number }>()
      : null,
    loadCategories(env),
  ]);
  const labels = new Map(cats.map((c) => [c.slug, c.label]));
  const label = (slug: string) => labels.get(slug) ?? (slug === UNCATEGORIZED ? "Uncategorized" : slug);
  const total = all?.total ?? null;
  return {
    nutrient: q.nutrient,
    group: q.group,
    total,
    items: all?.items ?? 0,
    /** Items in the range with no value for this nutrient. */
    missing: all?.missing ?? 0,
    search: q.search || null,
    matched: matched && { ...matched, share: share(matched.value, total) },
    rows: top.results.map((r) => ({
      key: r.key,
      label: q.group === "food" ? r.key : label(r.key),
      category: r.category,
      category_label: label(r.category),
      items: r.items,
      meals: r.meals,
      value: r.value,
      share: share(r.value, total),
    })),
  };
}
