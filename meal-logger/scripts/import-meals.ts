// One-off: import meals from a JSON file (converted from another tracker's log) for one user.
// Numbers in the file are kept as given; fields that are null (item fat, meal calcium, meal vitamin K) are estimated by Claude.
// Meal totals for kcal/protein/carbs/fat are the item sums, like everywhere else in the app.
// Safe to re-run: meal ids are fixed in the file and meals that already exist are skipped.
// Usage: npm run import:meals -- import/<file>.json --email you@example.com            (local D1)
//        npm run import:meals -- import/<file>.json --email you@example.com --remote   (production D1)
import { readFileSync } from "node:fs";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { model, type Env } from "../src/env";
import { assertSchema, badJson, client, fallback } from "../src/llm";
import { parseLocalDateTime } from "../src/time";
import { d1, q, target } from "./d1";

const Item = z.object({
  name: z.string(), portion: z.string(),
  calories: z.number(), protein_g: z.number(), carbs_g: z.number(), fat_g: z.number().nullable(),
});
const Meal = z.object({
  id: z.string().regex(/^import-[\w-]+$/), eaten_at_local: z.string(), title: z.string(),
  fiber_g: z.number(), calcium_mg: z.number().nullable(), vitamin_k_mcg: z.number().nullable(),
  items: z.array(Item).min(1),
});
const File = z.object({ source_file: z.string(), timezone: z.string(), meals: z.array(Meal) });
type Meal = z.infer<typeof Meal>;

const Fill = z.object({
  item_fat_g: z.array(z.number()).describe("Fat in grams for every item, in the order given"),
  calcium_mg: z.number().describe("Total calcium for the meal in mg"),
  vitamin_k_mcg: z.number().describe("Total vitamin K (K1 + K2) for the meal in micrograms"),
});

const file = process.argv[2];
const email = process.argv[process.argv.indexOf("--email") + 1]?.toLowerCase();
if (!file || !process.argv.includes("--email") || !email || email.startsWith("--")) {
  console.error("Usage: npm run import:meals -- <file.json> --email you@example.com [--remote]");
  process.exit(1);
}
if (!process.env.ANTHROPIC_API_KEY && process.env.MOCK_ESTIMATE !== "1") {
  console.error("ANTHROPIC_API_KEY is not set (the npm script reads it from .env.prod)");
  process.exit(1);
}
const env = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_MODEL: process.env.CLAUDE_MODEL, MOCK_ESTIMATE: process.env.MOCK_ESTIMATE } as Env;
const data = File.parse(JSON.parse(readFileSync(file, "utf8")));

/** Claude's estimates for the null fields only. One call per meal. */
async function fillGaps(m: Meal): Promise<z.infer<typeof Fill>> {
  if (env.MOCK_ESTIMATE === "1") return { item_fat_g: m.items.map(() => 5), calcium_mg: 80, vitamin_k_mcg: 95 };
  const res = await client(env).beta.messages.parse({
    ...fallback(),
    model: model(env),
    max_tokens: 4000,
    system: "You fill in missing nutrition values for meals someone already logged. Use typical food-composition values (Japanese foods where relevant) for the listed items and portions, consistent with the values already given. For calcium and vitamin K, count dairy, fortified foods, small-boned fish, leafy greens, seaweed and natto. Give your single best estimate; never leave fields empty.",
    output_config: { effort: "low", format: betaZodOutputFormat(Fill) },
    messages: [{ role: "user", content: `Meal: ${m.title}\nItems (JSON; null fat means unknown): ${JSON.stringify(m.items)}\nKnown meal fiber_g: ${m.fiber_g}` }],
  }).catch(badJson);
  assertSchema(res);
  if (res.stop_reason === "refusal") throw new Error("The model declined");
  const out = res.parsed_output;
  if (!out) throw new Error(`Could not parse (stop_reason: ${res.stop_reason})`);
  if (out.item_fat_g.length !== m.items.length) throw new Error(`Got ${out.item_fat_g.length} fat values for ${m.items.length} items`);
  return out;
}

const user = d1(`SELECT id FROM users WHERE email = ${q(email)}`)[0];
if (!user) {
  console.error(`No user ${email} in ${target} D1. Sign in to the app once first.`);
  process.exit(1);
}
const existing = new Set(d1(`SELECT id FROM meals WHERE id IN (${data.meals.map((m) => q(m.id)).join(",")})`).map((r) => r.id));
console.log(`${data.meals.length} meal(s) in ${file}, ${existing.size} already imported (${target})`);

const r1 = (n: number) => Math.max(0, Math.round(n * 10) / 10);
let failed = 0;
for (const m of data.meals) {
  if (existing.has(m.id)) continue;
  try {
    const eatenAt = parseLocalDateTime(m.eaten_at_local, data.timezone);
    if (!eatenAt) throw new Error(`Bad eaten_at_local ${m.eaten_at_local}`);
    const needsFill = m.calcium_mg == null || m.vitamin_k_mcg == null || m.items.some((i) => i.fat_g == null);
    const fill = needsFill ? await fillGaps(m) : null;
    const items = m.items.map((i, n) => ({ ...i, fat_g: i.fat_g ?? r1(fill!.item_fat_g[n]) }));
    const sum = (k: "calories" | "protein_g" | "carbs_g" | "fat_g") => items.reduce((a, i) => a + i[k], 0);
    const t = new Date().toISOString();
    const row = {
      id: m.id, user_id: user.id, eaten_at: eatenAt.toISOString(), note: null, title: m.title,
      calories: Math.round(sum("calories")), protein_g: r1(sum("protein_g")), carbs_g: r1(sum("carbs_g")), fat_g: r1(sum("fat_g")),
      fiber_g: m.fiber_g, calcium_mg: m.calcium_mg ?? Math.round(fill!.calcium_mg), vitamin_k_mcg: m.vitamin_k_mcg ?? Math.round(fill!.vitamin_k_mcg),
      items_json: JSON.stringify(items), confidence: "medium", source: "import", model: "import", created_at: t, updated_at: t,
    };
    const cols = Object.keys(row) as (keyof typeof row)[];
    const filled = [
      m.items.some((i) => i.fat_g == null) && "item fat", m.calcium_mg == null && "calcium", m.vitamin_k_mcg == null && "vitamin K",
    ].filter(Boolean).join(", ");
    const reason = `imported from ${data.source_file}${filled ? `; Claude estimated ${filled}` : ""}`;
    d1(`INSERT INTO meals (${cols.join(", ")}) VALUES (${cols.map((c) => q(row[c])).join(", ")});
        INSERT INTO meal_edits (meal_id, user_id, action, before_json, after_json, reason, source)
        VALUES (${q(m.id)}, ${q(user.id)}, 'create', NULL, ${q(JSON.stringify(row))}, ${q(reason)}, 'import');`);
    console.log(`${m.eaten_at_local} ${m.title}: ${row.calories} kcal · P ${row.protein_g} · C ${row.carbs_g} · F ${row.fat_g} · Ca ${row.calcium_mg} mg · K ${row.vitamin_k_mcg} µg${filled ? ` (estimated: ${filled})` : ""}`);
  } catch (e) {
    failed++;
    console.error(`FAILED ${m.id}:`, e);
  }
}
console.log(`Done. ${data.meals.length - existing.size - failed} imported, ${failed} failed.`);
if (failed) process.exit(1);
