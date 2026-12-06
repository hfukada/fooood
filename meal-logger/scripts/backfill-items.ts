// One-off: give items logged before per-item details a generic food name, a category, and fiber, calcium and vitamin K.
// Calories, protein, carbs and fat are left alone. The meal's fiber, calcium and vitamin K become the item sums.
// Each change is recorded in meal_edits. Safe to re-run: only meals with an item missing a category are touched.
// Usage: npm run backfill:items            (local D1)
//        npm run backfill:items -- --remote (production D1; run `npm run db:migrate` first)
import type { Env } from "../src/env";
import { estimateItemDetails, type StoredItem } from "../src/estimate";
import type { Category } from "../src/foods";
import type { MealRow } from "../src/meals";
import { d1, q, target } from "./d1";

if (!process.env.ANTHROPIC_API_KEY && process.env.MOCK_ESTIMATE !== "1") {
  console.error("ANTHROPIC_API_KEY is not set (the npm script reads it from .env.prod)");
  process.exit(1);
}
const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_MODEL: process.env.CLAUDE_MODEL, MOCK_ESTIMATE: process.env.MOCK_ESTIMATE } as Env;

const categories = d1("SELECT slug, label FROM food_categories ORDER BY sort") as unknown as Category[];
if (categories.length === 0) {
  console.error(`No food categories in ${target} D1. Apply the migrations first.`);
  process.exit(1);
}
const all = d1("SELECT * FROM meals WHERE items_json IS NOT NULL ORDER BY eaten_at") as unknown as MealRow[];
const meals = all.filter((m) => (JSON.parse(m.items_json!) as StoredItem[]).some((i) => i.category === undefined));
console.log(`${meals.length} meal(s) to backfill (${target})`);

const sum = (items: { [k: string]: unknown }[], k: string, digits: number) =>
  Math.round(items.reduce((a, i) => a + (i[k] as number), 0) * 10 ** digits) / 10 ** digits;
let failed = 0;
for (const m of meals) {
  try {
    const items = JSON.parse(m.items_json!) as StoredItem[];
    const details = await estimateItemDetails(env, { title: m.title ?? "Meal", note: m.note, items, fiber_g: m.fiber_g, calcium_mg: m.calcium_mg, vitamin_k_mcg: m.vitamin_k_mcg }, categories);
    // Values already on an item win over the new estimate.
    const merged = items.map((i, n) => ({ ...details[n], ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) }));
    const after: MealRow = {
      ...m, items_json: JSON.stringify(merged),
      fiber_g: sum(merged, "fiber_g", 1), calcium_mg: sum(merged, "calcium_mg", 0), vitamin_k_mcg: sum(merged, "vitamin_k_mcg", 0),
      updated_at: new Date().toISOString(),
    };
    d1(`UPDATE meals SET items_json = ${q(after.items_json)}, fiber_g = ${q(after.fiber_g)}, calcium_mg = ${q(after.calcium_mg)}, vitamin_k_mcg = ${q(after.vitamin_k_mcg)}, updated_at = ${q(after.updated_at)} WHERE id = ${q(m.id)};
        INSERT INTO meal_edits (meal_id, user_id, action, before_json, after_json, reason, source)
        VALUES (${q(m.id)}, ${q(m.user_id)}, 'update', ${q(JSON.stringify(m))}, ${q(JSON.stringify(after))}, 'backfill item food, category, fiber, calcium and vitamin K', 'script');`);
    const delta = (k: "fiber_g" | "calcium_mg" | "vitamin_k_mcg") => `${m[k] ?? "?"}->${after[k]}`;
    console.log(`${m.eaten_at.slice(0, 10)} ${m.title ?? "Meal"}: ${merged.map((i) => `${i.food} [${i.category}]`).join(", ")} | fiber ${delta("fiber_g")} g, Ca ${delta("calcium_mg")} mg, K ${delta("vitamin_k_mcg")} µg`);
  } catch (e) {
    failed++;
    console.error(`FAILED ${m.id} (${m.title}):`, e);
  }
}
console.log(`Done. ${meals.length - failed} updated, ${failed} failed.`);
if (failed) process.exit(1);
