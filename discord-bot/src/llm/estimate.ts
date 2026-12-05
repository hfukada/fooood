// Photo/text -> macro estimate. Same signature as the web app's src/estimate.ts
// (estimateMeal), so when the bot is mounted inside the web app you can import
// that one instead and delete this file.
import type Anthropic from "@anthropic-ai/sdk";
import type { Env } from "../env";
import { model } from "../env";
import type { MealItem } from "../db";
import { client, fallback, textOf } from "./client";

export interface EstimateInput {
  imageBase64?: string;
  mediaType?: string;
  note?: string;
  /** Existing estimate to revise, plus what the user said was wrong. */
  previous?: Estimate;
  correction?: string;
  /** Bot only: user's local "now", so phrases like "lunch yesterday" resolve. */
  nowLocal?: string;
}

export interface Estimate {
  title: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number;
  items: MealItem[];
  confidence: "low" | "medium" | "high";
  notes: string;
  model: string;
  /** Bot only: local "YYYY-MM-DDTHH:MM" if the note says when it was eaten, else "". */
  eaten_at_local?: string;
}

const num = { type: "number" };
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "items", "confidence", "notes", "eaten_at_local"],
  properties: {
    title: { type: "string", description: "Short name for the meal, e.g. 'Chicken burrito bowl'" },
    calories: num, protein_g: num, carbs_g: num, fat_g: num, fiber_g: num,
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "portion", "calories", "protein_g", "carbs_g", "fat_g"],
        properties: { name: { type: "string" }, portion: { type: "string" }, calories: num, protein_g: num, carbs_g: num, fat_g: num },
      },
    },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    notes: { type: "string", description: "One or two sentences on assumptions made (portion sizes, hidden oils, etc.)" },
    eaten_at_local: { type: "string", description: "Local time 'YYYY-MM-DDTHH:MM' only if the user's note says when it was eaten; otherwise empty string" },
  },
} as const;

const SYSTEM = `You estimate the nutrition of a meal from a photo and/or a short note.
Identify each food item, estimate its portion from visual cues (plate size, utensils, packaging), and estimate calories, protein, carbohydrate, fat and fiber.
Account for cooking oils, sauces and dressings that are likely but not obvious. If the note gives facts (brand, weight, "half eaten", "no rice"), they override what you see.
Item values must add up to the totals. Use realistic restaurant or home portions; do not round everything to 100s.
If something is not food or the image is unusable, return zeros with confidence "low" and say why in notes.`;

export async function estimateMeal(env: Env, input: EstimateInput): Promise<Estimate> {
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (input.imageBase64) {
    content.push({ type: "image", source: { type: "base64", media_type: imageType(input.mediaType), data: input.imageBase64 } });
  }
  const lines: string[] = [];
  if (input.nowLocal) lines.push(`Current local time: ${input.nowLocal}`);
  lines.push(input.note ? `User's note: ${input.note}` : "No note from the user.");
  if (input.previous) {
    const { model: _m, ...prev } = input.previous;
    lines.push(`Previous estimate:\n${JSON.stringify(prev)}`);
    lines.push(`The user says this needs correcting: ${input.correction ?? "(no detail)"}\nReturn the full revised estimate.`);
  }
  content.push({ type: "text", text: lines.join("\n\n") });

  const res = await client(env).beta.messages.create({
    ...fallback(),
    model: model(env),
    max_tokens: 4000,
    // Low effort keeps the reply inside the Worker's post-response time budget.
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
    system: SYSTEM,
    messages: [{ role: "user", content }],
  });

  if (res.stop_reason === "refusal") throw new Error("The model declined to estimate this one.");
  if (res.stop_reason === "max_tokens") throw new Error("The estimate was cut off. Try again with a shorter note.");
  const parsed = JSON.parse(textOf(res.content));
  return { ...parsed, model: res.model ?? model(env) } as Estimate;
}

type ImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
function imageType(t?: string): ImageType {
  return (["image/jpeg", "image/png", "image/gif", "image/webp"] as const).find((x) => x === t) ?? "image/jpeg";
}
