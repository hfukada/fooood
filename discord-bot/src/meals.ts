import type { Meal } from "./db";
import type { Estimate } from "./llm/estimate";

export function mealFromEstimate(est: Estimate, o: { userId: string; note: string | null; eatenAt: Date; photoKey: string | null; id?: string }): Omit<Meal, "created_at" | "updated_at"> {
  return {
    id: o.id ?? crypto.randomUUID(), user_id: o.userId, eaten_at: o.eatenAt.toISOString(), photo_key: o.photoKey,
    note: o.note, title: est.title, calories: est.calories, protein_g: est.protein_g, carbs_g: est.carbs_g, fat_g: est.fat_g,
    fiber_g: est.fiber_g, items_json: JSON.stringify(est.items), confidence: est.confidence, source: "discord", model: est.model,
  };
}

export const photoKey = (userId: string, mealId: string) => `photos/${userId}/${mealId}.jpg`;
