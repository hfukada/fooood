// One-off: estimate calcium and vitamin K for meals logged before they were tracked. Other numbers are left alone.
// Each change is recorded in meal_edits. Safe to re-run: only meals with calcium_mg IS NULL are touched.
// Usage: npm run backfill:nutrients            (local D1)
//        npm run backfill:nutrients -- --remote (production D1; run `npm run db:migrate` first)
import type { Env } from "../src/env";
import { estimateMicros } from "../src/estimate";
import type { MealRow } from "../src/meals";
import { d1, q, target } from "./d1";

if (!process.env.ANTHROPIC_API_KEY && process.env.MOCK_ESTIMATE !== "1") {
  console.error("ANTHROPIC_API_KEY is not set (the npm script reads it from .env.prod)");
  process.exit(1);
}
const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_MODEL: process.env.CLAUDE_MODEL, MOCK_ESTIMATE: process.env.MOCK_ESTIMATE } as Env;

const meals = d1("SELECT * FROM meals WHERE calcium_mg IS NULL ORDER BY eaten_at") as unknown as MealRow[];
console.log(`${meals.length} meal(s) to backfill (${target})`);
let failed = 0;
for (const m of meals) {
  try {
    const est = await estimateMicros(env, { title: m.title ?? "Meal", note: m.note, items: m.items_json ? JSON.parse(m.items_json) : [] });
    const after = { ...m, ...est, updated_at: new Date().toISOString() };
    d1(`UPDATE meals SET calcium_mg = ${q(est.calcium_mg)}, vitamin_k_mcg = ${q(est.vitamin_k_mcg)}, updated_at = ${q(after.updated_at)} WHERE id = ${q(m.id)};
        INSERT INTO meal_edits (meal_id, user_id, action, before_json, after_json, reason, source)
        VALUES (${q(m.id)}, ${q(m.user_id)}, 'update', ${q(JSON.stringify(m))}, ${q(JSON.stringify(after))}, 'backfill calcium and vitamin K', 'script');`);
    console.log(`${m.eaten_at.slice(0, 10)} ${m.title ?? "Meal"}: Ca ${est.calcium_mg} mg, K ${est.vitamin_k_mcg} µg`);
  } catch (e) {
    failed++;
    console.error(`FAILED ${m.id} (${m.title}):`, e);
  }
}
console.log(`Done. ${meals.length - failed} updated, ${failed} failed.`);
if (failed) process.exit(1);
