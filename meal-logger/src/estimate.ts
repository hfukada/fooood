import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Env } from "./env";

export const MealItem = z.object({
  name: z.string(),
  portion: z.string().describe("Estimated amount, e.g. '1 cup', '150 g', '2 slices'"),
  calories: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
});

export const MealEstimate = z.object({
  title: z.string().describe("Short name for the meal, e.g. 'Chicken teriyaki bowl'"),
  items: z.array(MealItem),
  calories: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
  fiber_g: z.number(),
  confidence: z.enum(["low", "medium", "high"]),
  notes: z.string().describe("One or two sentences on key assumptions (portion size, oil, hidden ingredients)"),
});

export type MealEstimate = z.infer<typeof MealEstimate>;
export type EstimateResult = MealEstimate & { model: string };

export interface EstimateInput {
  imageBase64?: string;
  mediaType?: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  note?: string;
  /** Existing estimate to revise (used for corrections from the web app or Discord chat). */
  previous?: Omit<MealEstimate, "notes"> & { notes?: string };
  /** What the user says is wrong, e.g. "it was a half portion" or "no rice". */
  correction?: string;
}

const SYSTEM = `You are a nutrition estimator for a personal meal log. Given a photo of a meal and/or a text description, identify each food item, estimate its portion from visual cues (plate size, utensils, packaging), and estimate calories and macronutrients.

Guidelines:
- Give your single best estimate for every number; never leave fields empty. Use typical restaurant or home-cooking values when unsure, and include likely hidden calories such as cooking oil, butter and sauces.
- The meal-level calories, protein_g, carbs_g and fat_g must equal the sums over items (fiber_g is meal-level only).
- Trust the user's text over the photo when they conflict (for example, "I only ate half" or "this is diet soda").
- When revising a previous estimate, keep everything the user did not dispute and change only what their correction implies.
- confidence is "high" for packaged foods or clearly identifiable simple meals, "medium" for typical plated meals, "low" when items or portions are hard to see.`;

export async function estimateMeal(env: Env, input: EstimateInput): Promise<EstimateResult> {
  if (!input.imageBase64 && !input.note && !input.previous) {
    throw new Error("Need a photo, a note, or a previous estimate");
  }
  if (env.MOCK_ESTIMATE === "1") return mockEstimate(input);
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const model = env.CLAUDE_MODEL || "claude-opus-5-5";

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (input.imageBase64) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: input.mediaType ?? "image/jpeg", data: input.imageBase64 },
    });
  }
  const lines: string[] = [];
  if (input.note) lines.push(`User's note about this meal: ${input.note}`);
  if (input.previous) lines.push(`Previous estimate (JSON): ${JSON.stringify(input.previous)}`);
  if (input.correction) lines.push(`User's correction: ${input.correction}`);
  if (lines.length === 0) lines.push("Estimate the nutrition for the meal in this photo.");
  content.push({ type: "text", text: lines.join("\n\n") });

  const response = await client.beta.messages.parse({
    model,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: "medium", format: betaZodOutputFormat(MealEstimate) },
    // If a safety classifier declines, the API retries on a fallback model in the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal") {
    throw new Error("The model declined to estimate this meal");
  }
  const parsed = response.parsed_output;
  if (!parsed) throw new Error(`Could not parse estimate (stop_reason: ${response.stop_reason})`);
  return { ...normalize(parsed), model: response.model };
}

/** Rounds numbers and makes meal totals match the item sums. */
export function normalize(e: MealEstimate): MealEstimate {
  const r1 = (n: number) => Math.max(0, Math.round(n * 10) / 10);
  const items = e.items.map((i) => ({
    ...i,
    calories: Math.max(0, Math.round(i.calories)),
    protein_g: r1(i.protein_g),
    carbs_g: r1(i.carbs_g),
    fat_g: r1(i.fat_g),
  }));
  if (items.length === 0) {
    return { ...e, calories: Math.max(0, Math.round(e.calories)), protein_g: r1(e.protein_g), carbs_g: r1(e.carbs_g), fat_g: r1(e.fat_g), fiber_g: r1(e.fiber_g) };
  }
  const sum = (k: "calories" | "protein_g" | "carbs_g" | "fat_g") => items.reduce((a, i) => a + i[k], 0);
  return {
    ...e,
    items,
    calories: Math.round(sum("calories")),
    protein_g: r1(sum("protein_g")),
    carbs_g: r1(sum("carbs_g")),
    fat_g: r1(sum("fat_g")),
    fiber_g: r1(e.fiber_g),
  };
}

function mockEstimate(input: EstimateInput): EstimateResult {
  const half = /half/i.test(`${input.note ?? ""} ${input.correction ?? ""}`);
  const k = half ? 0.5 : 1;
  return {
    ...normalize({
      title: input.previous?.title || "Grilled chicken, rice and broccoli",
      items: [
        { name: "Grilled chicken breast", portion: `${150 * k} g`, calories: 248 * k, protein_g: 46 * k, carbs_g: 0, fat_g: 5.4 * k },
        { name: "White rice", portion: `${1 * k} cup`, calories: 205 * k, protein_g: 4.3 * k, carbs_g: 45 * k, fat_g: 0.4 * k },
        { name: "Steamed broccoli", portion: "1 cup", calories: 55, protein_g: 3.7, carbs_g: 11, fat_g: 0.6 },
      ],
      calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 5,
      confidence: "medium",
      notes: "Mock estimate for local testing.",
    }),
    model: "mock",
  };
}
