// /ask: chat about meals, with tools that read and change the user's own data.
import type Anthropic from "@anthropic-ai/sdk";
import type { Env } from "../env";
import { model, tz } from "../env";
import { estimateMeal, type EstimateOptions } from "../estimate";
import { schemaFailed, client, fallback, textOf } from "../llm";
import { foodStats, GROUPS, parseFoodQuery } from "../foods";
import { NUTRIENTS } from "../goals";
import { applyEstimate, deleteMeal, type Editable, getMeal, insertMeal, listMeals, type MealRow, rowToEstimate, totals, updateMeal } from "../meals";
import { localDate, localDateTime, localDayRange, parseLocalDateTime } from "../time";
import { appendChat, loadChat } from "./history";

/**
 * Work after Discord's 3-second acknowledgement has about 30 seconds (waitUntil).
 * Low effort and no retry keep each Claude call inside that; a retry could not finish in time anyway.
 */
export const BOT_LLM: EstimateOptions = { effort: "low", timeout: 25_000, maxRetries: 0 };

const SYSTEM = `You are a friendly nutrition assistant inside Discord for a small household meal tracker.
Users log meals by photo or text; estimates were made by an AI and are often off. You can't see their photos. Your job is to answer questions about what they ate and fix the numbers when they tell you something is wrong.

Rules:
- Use the tools to look up meals before answering questions about them. Never invent meal ids.
- Meals they just logged appear in the conversation with their [meal_id: ...]; "this", "that" or "lunch" usually means the most recent one.
- When the user corrects a meal ("that was a half portion", "no rice", "it was 2 eggs not 3", "I also had ice cream"), prefer re_estimate_meal with their correction. Use update_meal only when they give exact numbers or a simple field change (time, title).
- Additions and removals belong to the meal being discussed. Use add_meal only when the user says it is a separate meal.
- If it is unclear which meal they mean, list candidates and ask; do not guess when several meals fit.
- Only delete a meal when the user clearly asks to.
- For patterns ("top calcium sources this month", "how many calories from ice cream this week"), use food_stats. Items have a generic food name and a category; search matches either the food name or the item name. For per-meal item questions ("highest-calorie item in each meal"), use list_meals with include_items.
- After a change, list the meal's items with portion and macros, then the meal totals including fiber, calcium (mg) and vitamin K (µg).
- Keep replies short: Discord messages are capped at 2000 characters. Use plain text and simple bullet lists. Round calories to whole numbers and grams to whole grams.`;

const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_meals",
    description: "List the user's meals between two local dates (inclusive), with per-meal macros and the totals for the range. include_items adds each meal's items (name, food, category, portion, nutrients).",
    input_schema: {
      type: "object", additionalProperties: false, required: ["from_date", "to_date", "include_items"],
      properties: { from_date: { type: "string", description: "YYYY-MM-DD" }, to_date: { type: "string", description: "YYYY-MM-DD" }, include_items: { type: "boolean" } },
    },
    strict: true,
  },
  {
    name: "food_stats",
    description: "Which foods or food categories contribute most of one nutrient between two local dates (inclusive), with each one's total and % share. With search, also the total and share for matching foods. Items without a value for the nutrient are counted in 'missing'.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["from_date", "to_date", "nutrient", "group_by", "search", "limit"],
      properties: {
        from_date: { type: "string", description: "YYYY-MM-DD" }, to_date: { type: "string", description: "YYYY-MM-DD" },
        nutrient: { type: "string", enum: [...NUTRIENTS] },
        group_by: { type: "string", enum: [...GROUPS] },
        search: { type: "string", description: "Food to look up, e.g. 'ice cream'; empty string for none" },
        limit: { type: "integer", description: "How many top rows, 1-50" },
      },
    },
    strict: true,
  },
  {
    name: "get_meal",
    description: "Full detail for one meal, including the per-item breakdown and the user's original note.",
    input_schema: { type: "object", additionalProperties: false, required: ["meal_id"], properties: { meal_id: { type: "string" } } },
    strict: true,
  },
  {
    name: "re_estimate_meal",
    description: "Re-run the nutrition estimate for a meal from its previous estimate, its original note and the user's correction, and save the result. The original photo is not available.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["meal_id", "correction"],
      properties: { meal_id: { type: "string" }, correction: { type: "string", description: "What the user said is wrong, in their words plus any detail from the chat" } },
    },
    strict: true,
  },
  {
    name: "update_meal",
    description: "Set specific fields on a meal directly. Only include the fields to change. Totals are not recomputed from items, so set both if needed.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["meal_id", "reason"],
      properties: {
        meal_id: { type: "string" },
        reason: { type: "string" },
        title: { type: "string" },
        eaten_at_local: { type: "string", description: "Local time YYYY-MM-DDTHH:MM" },
        calories: { type: "number" }, protein_g: { type: "number" }, carbs_g: { type: "number" }, fat_g: { type: "number" }, fiber_g: { type: "number" },
        calcium_mg: { type: "number" }, vitamin_k_mcg: { type: "number" },
      },
    },
  },
  {
    name: "add_meal",
    description: "Log a new meal from a text description only (no photo).",
    input_schema: {
      type: "object", additionalProperties: false, required: ["description", "eaten_at_local"],
      properties: {
        description: { type: "string" },
        eaten_at_local: { type: "string", description: "Local time YYYY-MM-DDTHH:MM, or empty string for now" },
      },
    },
    strict: true,
  },
  {
    name: "delete_meal",
    description: "Delete a meal. Only when the user explicitly asks.",
    input_schema: { type: "object", additionalProperties: false, required: ["meal_id", "reason"], properties: { meal_id: { type: "string" }, reason: { type: "string" } } },
    strict: true,
  },
];

const MAX_ROUNDS = 6;

export async function chat(env: Env, userId: string, text: string): Promise<string> {
  const zone = tz(env);
  const nowLocal = localDateTime(new Date(), zone);
  const history = await loadChat(env, userId);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: "user", content: `[${nowLocal}, today is ${localDate(new Date(), zone)}, time zone ${zone}]\n${text}` },
  ];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await client(env, { timeout: BOT_LLM.timeout, maxRetries: BOT_LLM.maxRetries }).beta.messages.create({
      ...fallback(),
      model: model(env),
      max_tokens: 4000,
      output_config: { effort: "low" },
      // App-wide: tools + system, the same for everyone. Per user: top-level caching moves a breakpoint to the end of
      // this user's conversation, so each tool round re-reads the rounds before it.
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: TOOLS,
      cache_control: { type: "ephemeral" },
      messages,
    });
    if (res.stop_reason === "refusal") return "Sorry, I can't help with that one.";
    if (schemaFailed(res)) return "Sorry, my reply came back incomplete. Please try again.";
    messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
    const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || calls.length === 0) {
      const reply = textOf(res.content) || "(no reply)";
      await appendChat(env, userId, text, reply);
      return reply;
    }
    const results = await Promise.all(calls.map(async (c): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
      try {
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(await runTool(env, userId, c.name, c.input as any)) };
      } catch (e) {
        return { type: "tool_result", tool_use_id: c.id, content: String((e as Error).message ?? e), is_error: true };
      }
    }));
    messages.push({ role: "user", content: results });
  }
  return "That took too many steps. Try asking something more specific.";
}

/** Compact view of a meal for the model. */
function view(m: MealRow, zone: string) {
  const r = (n: number | null) => (n == null ? null : Math.round(n));
  return {
    id: m.id, title: m.title, eaten_at_local: localDateTime(new Date(m.eaten_at), zone),
    calories: r(m.calories), protein_g: r(m.protein_g), carbs_g: r(m.carbs_g), fat_g: r(m.fat_g),
    fiber_g: r(m.fiber_g), calcium_mg: r(m.calcium_mg), vitamin_k_mcg: r(m.vitamin_k_mcg), confidence: m.confidence,
  };
}

const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v) throw new Error(`${name} is required`);
  return v;
};

export async function runTool(env: Env, userId: string, name: string, input: Record<string, unknown>): Promise<unknown> {
  const zone = tz(env);
  switch (name) {
    case "list_meals": {
      if (!isDate(input.from_date) || !isDate(input.to_date)) throw new Error("Dates must be YYYY-MM-DD");
      const { start, end } = localDayRange(input.from_date, input.to_date, zone);
      const meals = await listMeals(env, userId, start, end);
      const t = totals(meals);
      return { meals: meals.map((m) => ({ ...view(m, zone), ...(input.include_items === true && { items: JSON.parse(m.items_json || "[]") }) })), totals: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v)])) };
    }
    case "food_stats": {
      if (!isDate(input.from_date) || !isDate(input.to_date)) throw new Error("Dates must be YYYY-MM-DD");
      const { start, end } = localDayRange(input.from_date, input.to_date, zone);
      return foodStats(env, userId, parseFoodQuery({ from: start, to: end, nutrient: input.nutrient, group: input.group_by, search: input.search, limit: input.limit }));
    }
    case "get_meal": {
      const m = await getMeal(env, userId, str(input.meal_id, "meal_id"));
      if (!m) throw new Error("No meal with that id");
      return { ...view(m, zone), note: m.note, items: JSON.parse(m.items_json || "[]") };
    }
    case "re_estimate_meal": {
      const m = await getMeal(env, userId, str(input.meal_id, "meal_id"));
      if (!m) throw new Error("No meal with that id");
      const correction = str(input.correction, "correction");
      const est = await estimateMeal(env, { note: m.note ?? undefined, previous: rowToEstimate(m), correction, userId }, BOT_LLM);
      const after = await applyEstimate(env, userId, m.id, est, { reason: `re-estimate: ${correction}`, source: "discord" });
      if (!after) throw new Error("No meal with that id");
      return { before: view(m, zone), after: { ...view(after, zone), items: est.items }, assumptions: est.notes };
    }
    case "update_meal": {
      const changes: Partial<Record<Editable, string | number | null>> = {};
      for (const k of ["title", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "calcium_mg", "vitamin_k_mcg"] as const) {
        const v = input[k];
        if (v === undefined) continue;
        if (k === "title" ? typeof v !== "string" : typeof v !== "number" || !isFinite(v) || v < 0) throw new Error(`Bad value for ${k}`);
        changes[k] = v as string | number;
      }
      if (input.eaten_at_local !== undefined) {
        const d = parseLocalDateTime(String(input.eaten_at_local), zone);
        if (!d) throw new Error("eaten_at_local must be YYYY-MM-DDTHH:MM");
        changes.eaten_at = d.toISOString();
      }
      const after = await updateMeal(env, userId, str(input.meal_id, "meal_id"), changes, { reason: str(input.reason, "reason"), source: "discord", model: "manual" });
      if (!after) throw new Error("No meal with that id");
      return view(after, zone);
    }
    case "add_meal": {
      const description = str(input.description, "description");
      let when = new Date();
      if (input.eaten_at_local) {
        const d = parseLocalDateTime(String(input.eaten_at_local), zone);
        if (!d) throw new Error("eaten_at_local must be YYYY-MM-DDTHH:MM or empty");
        when = d;
      }
      const est = await estimateMeal(env, { note: description, userId }, BOT_LLM);
      const meal = await insertMeal(env, { id: crypto.randomUUID(), userId, eatenAt: when.toISOString(), note: description, source: "discord" }, est, "added from chat");
      return { ...view(meal, zone), assumptions: est.notes };
    }
    case "delete_meal": {
      const gone = await deleteMeal(env, userId, str(input.meal_id, "meal_id"), { reason: str(input.reason, "reason"), source: "discord" });
      if (!gone) throw new Error("No meal with that id");
      return { deleted: view(gone, zone) };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
