// /ask: chat about meals, with tools that read and change the user's own data.
import type Anthropic from "@anthropic-ai/sdk";
import type { Env } from "../env";
import { model, tz } from "../env";
import * as db from "../db";
import { localDate, localDateTime, localDayRange, parseLocalDateTime } from "../time";
import { client, fallback, textOf } from "./client";
import { estimateMeal, type Estimate } from "./estimate";
import { mealFromEstimate } from "../meals";

const SYSTEM = `You are a friendly nutrition assistant inside Discord for a small household meal tracker.
Users log meals by photo; estimates were made by an AI and are often off. Your job is to answer questions about what they ate and fix the numbers when they tell you something is wrong.

Rules:
- Use the tools to look up meals before answering questions about them. Never invent meal ids.
- When the user corrects a meal ("that was a half portion", "no rice", "it was 2 eggs not 3"), prefer re_estimate_meal with their correction. Use update_meal only when they give exact numbers or a simple field change (time, title).
- If it is unclear which meal they mean, list candidates and ask; do not guess when several meals fit.
- Only delete a meal when the user clearly asks to.
- After a change, state the new totals for that meal in one line.
- Keep replies short: Discord messages are capped at 2000 characters. Use plain text and simple bullet lists. Round calories to whole numbers and grams to whole grams.`;

const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "list_meals",
    description: "List the user's meals between two local dates (inclusive), with per-meal macros and the totals for the range.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["from_date", "to_date"],
      properties: { from_date: { type: "string", description: "YYYY-MM-DD" }, to_date: { type: "string", description: "YYYY-MM-DD" } },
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
    description: "Re-run the nutrition estimate for a meal (using its photo if it has one) with the user's correction, and save the result.",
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
  const history = await db.loadChat(env, userId);
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: "user", content: `[${nowLocal}, today is ${localDate(new Date(), zone)}, time zone ${zone}]\n${text}` },
  ];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await client(env).beta.messages.create({
      ...fallback(),
      model: model(env),
      max_tokens: 4000,
      output_config: { effort: "low" },
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: TOOLS,
      messages,
    });
    if (res.stop_reason === "refusal") return "Sorry, I can't help with that one.";
    messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
    const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || calls.length === 0) {
      const reply = textOf(res.content) || "(no reply)";
      await db.appendChat(env, userId, text, reply);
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
function view(m: db.Meal, zone: string) {
  return {
    id: m.id, title: m.title, eaten_at_local: localDateTime(new Date(m.eaten_at), zone),
    calories: Math.round(m.calories), protein_g: Math.round(m.protein_g), carbs_g: Math.round(m.carbs_g), fat_g: Math.round(m.fat_g),
    fiber_g: m.fiber_g == null ? null : Math.round(m.fiber_g), confidence: m.confidence, has_photo: !!m.photo_key,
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
      const meals = await db.listMeals(env, userId, start, end, 100);
      const t = db.totals(meals);
      return { meals: meals.map((m) => view(m, zone)), totals: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v)])) };
    }
    case "get_meal": {
      const m = await db.getMeal(env, userId, str(input.meal_id, "meal_id"));
      if (!m) throw new Error("No meal with that id");
      return { ...view(m, zone), note: m.note, items: JSON.parse(m.items_json || "[]") };
    }
    case "re_estimate_meal": {
      const m = await db.getMeal(env, userId, str(input.meal_id, "meal_id"));
      if (!m) throw new Error("No meal with that id");
      let imageBase64: string | undefined, mediaType: string | undefined;
      if (m.photo_key) {
        const obj = await env.PHOTOS.get(m.photo_key);
        if (obj) { imageBase64 = toBase64(await obj.arrayBuffer()); mediaType = obj.httpMetadata?.contentType ?? "image/jpeg"; }
      }
      const previous: Estimate = {
        title: m.title, calories: m.calories, protein_g: m.protein_g, carbs_g: m.carbs_g, fat_g: m.fat_g, fiber_g: m.fiber_g ?? 0,
        items: JSON.parse(m.items_json || "[]"), confidence: (m.confidence as Estimate["confidence"]) ?? "low", notes: "", model: m.model ?? "",
      };
      const est = await estimateMeal(env, { imageBase64, mediaType, note: m.note ?? undefined, previous, correction: str(input.correction, "correction") });
      const after = await db.updateMeal(env, userId, m.id, {
        title: est.title, calories: est.calories, protein_g: est.protein_g, carbs_g: est.carbs_g, fat_g: est.fat_g,
        fiber_g: est.fiber_g, items_json: JSON.stringify(est.items), confidence: est.confidence,
      }, `re-estimate: ${input.correction}`, est.model);
      return { before: view(m, zone), after: view(after!, zone), assumptions: est.notes };
    }
    case "update_meal": {
      const changes: Partial<Record<db.Editable, string | number | null>> = {};
      for (const k of ["title", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g"] as const) {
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
      const after = await db.updateMeal(env, userId, str(input.meal_id, "meal_id"), changes, str(input.reason, "reason"), "manual");
      if (!after) throw new Error("No meal with that id");
      return view(after, zone);
    }
    case "add_meal": {
      const est = await estimateMeal(env, { note: str(input.description, "description") });
      const when = input.eaten_at_local ? parseLocalDateTime(String(input.eaten_at_local), zone) : null;
      const meal = await db.insertMeal(env, mealFromEstimate(est, { userId, note: String(input.description), eatenAt: when ?? new Date(), photoKey: null }), "added from chat");
      return { ...view(meal, zone), assumptions: est.notes };
    }
    case "delete_meal": {
      const gone = await db.deleteMeal(env, userId, str(input.meal_id, "meal_id"), str(input.reason, "reason"));
      if (!gone) throw new Error("No meal with that id");
      return { deleted: view(gone, zone) };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
