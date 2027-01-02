import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { model, type Env, tz } from "./env";
import { localDateTime } from "./time";
import { type Category, loadCategories } from "./foods";
import { assertSchema, badJson, client, fallback, type ClientOptions } from "./llm";
import { type Habit, listHabits } from "./habits";
import { applyMyFoods, libraryForPrompt, listMyFoods, type MyFood } from "./myfoods";

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
export const isImageType = (t: string | null | undefined): t is ImageType => IMAGE_TYPES.includes(t as ImageType);
/** Claude's per-image limit. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Photos per estimate. Claude takes up to 100 a request; this keeps uploads, cost and latency sane. */
export const MAX_PHOTOS = 8;
export interface Photo { base64: string; mediaType: ImageType }

const ItemBase = z.object({
  name: z.string().describe("Display name, as specific as useful, e.g. 'Häagen-Dazs vanilla ice cream'"),
  food: z.string().describe("Generic food name for grouping: lowercase, singular, no brand, size or cooking detail, e.g. 'ice cream', 'white rice', 'milk', 'chicken breast'"),
  category: z.string(),
  portion: z.string().describe("Estimated amount, either grams ('150 g'), millilitres for drinks and other liquids ('350 ml') or a count ('2 units', '0.5 units'); nothing else"),
  calories: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
  fiber_g: z.number(),
  calcium_mg: z.number().describe("Calcium in mg"),
  vitamin_k_mcg: z.number().describe("Vitamin K (K1 + K2) in micrograms"),
});
/** Library match, asked for only when the user has a library. Stored items keep these only when they matched (applyMyFoods). */
const LibraryMatch = z.object({
  my_food_id: z.string().describe("id of the matching entry in the user's own foods, or empty string if none matches"),
  my_food_units: z.number().describe("How many of that entry's units this item is, e.g. 2 for two slices; 0 if no match"),
});

const MealBase = z.object({
  title: z.string().describe("Short name for the meal, e.g. 'Chicken teriyaki bowl'"),
  items: z.array(ItemBase),
  calories: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
  fiber_g: z.number(),
  calcium_mg: z.number().describe("Total calcium for the meal in mg"),
  vitamin_k_mcg: z.number().describe("Total vitamin K (K1 + K2) for the meal in micrograms"),
  confidence: z.enum(["low", "medium", "high"]),
  notes: z.string().describe("One or two sentences on key assumptions (portion size, oil, hidden ingredients)"),
  eaten_at_local: z.string().describe("Local time 'YYYY-MM-DDTHH:MM' only if the user's note says when it was eaten; otherwise empty string"),
});

/** category must be one of the known category slugs (food_categories), which live in D1, so the schema is built per request. */
const categoryEnum = (slugs: string[]) => {
  if (slugs.length === 0) throw new Error("No food categories to choose from");
  return z.enum(slugs as [string, ...string[]]).describe("Closest category; mixed_dishes for things that can't be split (pizza, burrito, curry), other only when nothing fits");
};
const mealEstimateSchema = (slugs: string[], withLibrary: boolean) => {
  const item = ItemBase.extend({ category: categoryEnum(slugs) });
  return MealBase.extend({ items: z.array(withLibrary ? item.extend(LibraryMatch.shape) : item) });
};

export type MealItem = z.infer<typeof ItemBase> & Partial<z.infer<typeof LibraryMatch>>;
/** Items as saved. Meals logged before per-item details were tracked lack food, category, fiber, calcium and vitamin K until backfilled. */
export type StoredItem = Omit<MealItem, ItemDetail> & Partial<Pick<MealItem, ItemDetail>>;
type ItemDetail = "food" | "category" | "fiber_g" | "calcium_mg" | "vitamin_k_mcg";
export type MealEstimate = Omit<z.infer<typeof MealBase>, "items"> & { items: MealItem[] };
export type EstimateResult = MealEstimate & { model: string };
/** Nutrients added after launch are optional: older meals may not have them yet. */
export type PreviousEstimate = Omit<MealEstimate, "notes" | "eaten_at_local" | "calcium_mg" | "vitamin_k_mcg" | "items"> &
  { notes?: string; calcium_mg?: number; vitamin_k_mcg?: number; items: StoredItem[] };

export interface EstimateInput {
  /** Photos of the meal, or with previous: photos of more food from the same meal, to add to it. Used for the estimate only, not stored. */
  images?: Photo[];
  note?: string;
  /** Existing estimate to revise (used for corrections from the web app or Discord chat). */
  previous?: PreviousEstimate;
  /** What the user says is wrong, e.g. "it was a half portion" or "no rice". */
  correction?: string;
  /** User's local "now", so phrases like "lunch yesterday" resolve into eaten_at_local. */
  nowLocal?: string;
  /** Whose "My foods" library, habits and recent meals (for leftovers) to use. Omit to estimate without them. */
  userId?: string;
  /** When the meal was eaten (ISO), if known: recent meals are the ones before it. Defaults to now. */
  eatenAt?: string;
}

/** How far back to look for meals this one may be leftovers or a repeat of, and how many to send. */
export const RECENT_DAYS = 3;
const RECENT_LIMIT = 20;

/** The user's meals in the RECENT_DAYS before `before`, oldest first, as the prompt lists them. */
async function recentMeals(env: Env, userId: string, before: Date) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM (SELECT eaten_at, title, items_json FROM meals WHERE user_id = ? AND eaten_at >= ? AND eaten_at < ?
     ORDER BY eaten_at DESC LIMIT ?) ORDER BY eaten_at`,
  ).bind(userId, new Date(before.getTime() - RECENT_DAYS * 864e5).toISOString(), before.toISOString(), RECENT_LIMIT)
    .all<{ eaten_at: string; title: string | null; items_json: string | null }>();
  const zone = tz(env);
  return results.map((m) => ({
    eaten: localDateTime(new Date(m.eaten_at), zone),
    title: m.title ?? "",
    items: (m.items_json ? (JSON.parse(m.items_json) as StoredItem[]) : []).map((i) => ({
      name: i.name, food: i.food, category: i.category, portion: i.portion, calories: i.calories, protein_g: i.protein_g, carbs_g: i.carbs_g,
      fat_g: i.fat_g, fiber_g: i.fiber_g, calcium_mg: i.calcium_mg, vitamin_k_mcg: i.vitamin_k_mcg,
    })),
  }));
}

export interface EstimateOptions extends ClientOptions {
  /** Defaults to medium. The Discord bot uses low to fit its time budget. */
  effort?: "low" | "medium" | "high";
}

const SYSTEM = `You are a nutrition estimator for a personal meal log. Given a photo of a meal and/or a text description, identify each food item, estimate its portion from visual cues (plate size, utensils, packaging), and estimate calories, macronutrients, fiber, calcium and vitamin K for each item.

Guidelines:
- portion is grams ("150 g") for anything weighed or served (rice, meat, salad), millilitres ("350 ml") for drinks and other liquids (milk, juice, beer, soup, broth), or a count ("2 units", "0.5 units") for countable things (eggs, slices, pieces, packaged items); put what one unit is in the name, e.g. "Shokupan (slice)". No cups, spoons or bowls.
- Give your single best estimate for every number; never leave fields empty. Use typical restaurant or home-cooking values when unsure, and include likely hidden calories such as cooking oil, butter and sauces.
- The meal-level totals must equal the sums over items for every nutrient.
- For each item, food is a short generic name used to group the same food across meals (the same food always gets the same name), and category is the closest allowed category.
- For calcium and vitamin K, count dairy, fortified foods (plant milks, tofu set with calcium, cereals), small-boned fish, leafy greens and natto, and use typical food-composition values.
- Several photos of a new meal show the same meal (different dishes, angles or close-ups of a label): count each food once even when it appears in more than one photo.
- Trust the user's text over the photo when they conflict (for example, "I only ate half" or "this is diet soda").
- When revising a previous estimate, keep everything the user did not dispute and change only what their correction implies.
- When photos come with a previous estimate, they show more food from that same meal (a second plate, a dessert, a drink): add their items to the previous items. Keep the previous items unless the user's correction says otherwise, and don't add a food again when a photo just shows something already in the previous estimate. Update the title if the meal is now better described another way.
- confidence is "high" for packaged foods or clearly identifiable simple meals, "medium" for typical plated meals, "low" when items or portions are hard to see.
- If something is not food or the image is unusable, return zeros with confidence "low" and say why in notes.
- eaten_at_local: only when the note says when the meal was eaten and the current local time is given; otherwise an empty string.
- When the user's own foods are listed, they are foods this user eats often, with exact per-unit values. Match an item to one when the note or photo names it (by name or alias) or it clearly looks like it (for example, sliced white bread when "Shokupan" is listed). For a match, set my_food_id and my_food_units (how many units, from the note, the photo or what the user usually has: 1 if unclear) and use units x the per-unit values; the user's values beat typical values. Otherwise set my_food_id to an empty string and my_food_units to 0.
- When the user's recent meals are listed and this meal is leftovers or a repeat of one of them (the note says so, e.g. "leftover curry" or "same as yesterday's lunch", or the photo shows the same dish), base the items on that meal's items: the same names, foods and categories, and its nutrient values per gram or per unit, scaled to the amount in this photo or note. Use what this photo or note shows for the amount; when it doesn't say, assume the same amount as before. Say which meal you used in notes, briefly. Otherwise ignore the recent meals.
- When the user's habits are listed, they say how this user usually eats, cooks and measures (for example "very little dressing" or "a spoonful of yogurt is 25 g"). Apply each habit to the items it concerns instead of typical values. What the photo or note clearly shows for this meal beats a habit, and a matched own food's per-unit values beat both. When a habit changed an estimate, say which in notes, briefly.`;

/**
 * The system prompt in two cached layers, so repeat requests reuse it:
 * 1. app: the instructions, identical for every user and request (cached for an hour, shared by all users);
 * 2. user: this user's habits and own foods, which change only when they edit them (cached for 5 minutes, e.g. a meal and its corrections).
 * Everything per request (photos, notes, the time, corrections) goes in messages, after both breakpoints.
 * Keep both layers byte-stable: no timestamps or ids, and the same order every time.
 */
export function buildSystem(app: string, user: string): Anthropic.Beta.BetaTextBlockParam[] {
  const blocks: Anthropic.Beta.BetaTextBlockParam[] = [{ type: "text", text: app, cache_control: { type: "ephemeral", ttl: "1h" } }];
  if (user) blocks.push({ type: "text", text: user, cache_control: { type: "ephemeral" } });
  return blocks;
}

/** The per-user system block: habits and own foods (both listed in a fixed order), or "" if the user has neither. */
export function userContext(habits: Habit[], library: MyFood[] = []): string {
  const parts: string[] = [];
  if (habits.length) parts.push(`User's habits:\n${habits.map((h) => `- ${h.text}`).join("\n")}`);
  if (library.length) parts.push(`User's own foods (JSON, values per unit): ${JSON.stringify(libraryForPrompt(library))}`);
  return parts.join("\n\n");
}

export async function estimateMeal(env: Env, input: EstimateInput, opts: EstimateOptions = {}): Promise<EstimateResult> {
  const images = input.images ?? [];
  if (images.length > MAX_PHOTOS) throw new Error(`At most ${MAX_PHOTOS} photos per meal`);
  if (!images.length && !input.note && !input.previous) {
    throw new Error("Need a photo, a note, or a previous estimate");
  }
  const [library, habits, recent] = input.userId
    ? await Promise.all([
      listMyFoods(env, input.userId), listHabits(env, input.userId),
      // A revision already has its meal's estimate; only new meals look for what they may be leftovers of.
      input.previous ? [] : recentMeals(env, input.userId, input.eatenAt ? new Date(input.eatenAt) : new Date()),
    ])
    : [[], [], []];
  if (env.MOCK_ESTIMATE === "1") return mockEstimate(input, library);
  const { effort = "medium", ...clientOpts } = opts;

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  images.forEach((img, i) => {
    if (images.length > 1) content.push({ type: "text", text: `Photo ${i + 1}:` });
    content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64 } });
  });
  const lines: string[] = [];
  if (input.nowLocal) lines.push(`Current local time: ${input.nowLocal}`);
  if (recent.length) lines.push(`User's meals in the last ${RECENT_DAYS} days, oldest first, for leftovers and repeats (JSON): ${JSON.stringify(recent)}`);
  if (input.note) lines.push(`User's note about this meal: ${input.note}`);
  if (input.previous) lines.push(`Previous estimate (JSON): ${JSON.stringify(input.previous)}`);
  if (input.previous && images.length) lines.push(`The ${images.length > 1 ? `${images.length} photos show` : "photo shows"} more food from this meal: add it to the previous estimate.`);
  if (input.correction) lines.push(`User's correction: ${input.correction}`);
  if (input.previous?.items.some((i) => i.category === undefined)) lines.push("Items in the previous estimate without food, category, fiber, calcium or vitamin K need those filled in.");
  if (!input.note && !input.previous) lines.push(images.length > 1 ? "Estimate the nutrition for the meal in these photos." : "Estimate the nutrition for the meal in this photo.");
  content.push({ type: "text", text: lines.join("\n\n") });

  const slugs = (await loadCategories(env)).map((c) => c.slug);
  const response = await client(env, clientOpts).beta.messages.parse({
    ...fallback(),
    model: model(env),
    max_tokens: 16000,
    system: buildSystem(SYSTEM, userContext(habits, library)),
    output_config: { effort, format: betaZodOutputFormat(mealEstimateSchema(slugs, library.length > 0)) },
    messages: [{ role: "user", content }],
  }).catch(badJson);

  assertSchema(response);
  if (response.stop_reason === "refusal") throw new Error("The model declined to estimate this meal");
  if (response.stop_reason === "max_tokens") throw new Error("The estimate was cut off. Try again with a shorter note.");
  const parsed = response.parsed_output;
  if (!parsed) throw new Error(`Could not parse estimate (stop_reason: ${response.stop_reason})`);
  return { ...normalize({ ...parsed, items: applyMyFoods(parsed.items, library) }), model: response.model };
}

const r1 = (n: number) => Math.max(0, Math.round(n * 10) / 10);
const r0 = (n: number) => Math.max(0, Math.round(n));
const SUMMED = ["calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "calcium_mg", "vitamin_k_mcg"] as const;
/** Rounding per nutrient: whole kcal, mg and µg; grams to 0.1. */
export const ROUND: Record<(typeof SUMMED)[number], (n: number) => number> = {
  calories: r0, protein_g: r1, carbs_g: r1, fat_g: r1, fiber_g: r1, calcium_mg: r0, vitamin_k_mcg: r0,
};
const roundAll = <T extends Record<(typeof SUMMED)[number], number>>(o: T): T =>
  ({ ...o, ...Object.fromEntries(SUMMED.map((k) => [k, ROUND[k](o[k])])) });

/** Rounds numbers, tidies food names and makes meal totals match the item sums. */
export function normalize(e: MealEstimate): MealEstimate {
  const items = e.items.map((i) => roundAll({ ...i, food: i.food.trim().toLowerCase() || i.name.trim().toLowerCase() }));
  if (items.length === 0) return roundAll({ ...e, items });
  const sums = Object.fromEntries(SUMMED.map((k) => [k, ROUND[k](items.reduce((a, i) => a + i[k], 0))]));
  return { ...e, items, ...sums };
}

/** Canned meal. Library foods named in the note (as "2 toast" or just "toast") are added as matched items, so the library path can be tested. */
function mockEstimate(input: EstimateInput, library: MyFood[] = []): EstimateResult {
  const text = `${input.correction ?? ""} ${input.note ?? ""}`; // correction first, so "it was 3 toast" wins over the note
  const half = /half/i.test(text);
  const k = half ? 0.5 : 1;
  const matched: MealItem[] = library.flatMap((f) => {
    const names = [f.name, ...f.aliases.split(",")].map((s) => s.trim()).filter(Boolean);
    for (const n of names) {
      const m = text.match(new RegExp(`(?:(\\d+(?:\\.\\d+)?)\\s+)?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
      if (m) return [{ name: f.name, food: "", category: "other", portion: f.unit, calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0,
        fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0, my_food_id: f.id, my_food_units: m[1] ? Number(m[1]) : 1 }];
    }
    return [];
  });
  return {
    ...normalize({
      title: input.previous?.title || "Grilled chicken, rice and broccoli",
      items: [
        { name: "Grilled chicken breast", food: "chicken breast", category: "meat", portion: `${150 * k} g`, calories: 248 * k, protein_g: 46 * k, carbs_g: 0, fat_g: 5.4 * k,
          fiber_g: 0, calcium_mg: 10 * k, vitamin_k_mcg: 0 },
        { name: "White rice", food: "white rice", category: "grains", portion: `${1 * k} cup`, calories: 205 * k, protein_g: 4.3 * k, carbs_g: 45 * k, fat_g: 0.4 * k,
          fiber_g: 0.6 * k, calcium_mg: 10 * k, vitamin_k_mcg: 0 },
        { name: "Steamed broccoli", food: "broccoli", category: "vegetables", portion: "1 cup", calories: 55, protein_g: 3.7, carbs_g: 11, fat_g: 0.6,
          fiber_g: 4.4, calcium_mg: 60, vitamin_k_mcg: 95 },
        ...applyMyFoods(matched, library),
        ...(input.previous ? (input.images ?? []) : []).map((_, i): MealItem => ({ name: `Added from photo ${i + 1}`, food: "added food", category: "other", portion: "1 units",
          calories: 100, protein_g: 5, carbs_g: 10, fat_g: 4, fiber_g: 1, calcium_mg: 20, vitamin_k_mcg: 0 })),
      ],
      calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0,
      confidence: "medium",
      notes: "Mock estimate for local testing.",
      eaten_at_local: "",
    }),
    model: "mock",
  };
}

export type ItemDetails = Pick<MealItem, ItemDetail>;

/**
 * Food name, category, fiber, calcium and vitamin K for each item of an already-logged meal, without touching its other numbers.
 * Used once to backfill meals logged before items carried these. Returns one entry per item, in order.
 */
export async function estimateItemDetails(
  env: Env,
  meal: { title: string; note: string | null; items: StoredItem[]; fiber_g: number | null; calcium_mg: number | null; vitamin_k_mcg: number | null },
  categories: Category[],
  opts: EstimateOptions = {},
): Promise<ItemDetails[]> {
  if (env.MOCK_ESTIMATE === "1") {
    const n = meal.items.length;
    return meal.items.map((i) => ({ food: i.name.toLowerCase(), category: "other", fiber_g: r1((meal.fiber_g ?? 0) / n), calcium_mg: r0((meal.calcium_mg ?? 0) / n), vitamin_k_mcg: r0((meal.vitamin_k_mcg ?? 0) / n) }));
  }
  const Details = z.object({
    items: z.array(ItemBase.pick({ food: true, fiber_g: true, calcium_mg: true, vitamin_k_mcg: true }).extend({ category: categoryEnum(categories.map((c) => c.slug)) }))
      .describe("One entry per listed item, in the same order"),
  });
  const { effort = "low", ...clientOpts } = opts;
  const response = await client(env, clientOpts).beta.messages.parse({
    ...fallback(),
    model: model(env),
    max_tokens: 8000,
    system: `You add details to meals that were already logged. For each listed item give:
- food: a short generic name used to group the same food across meals (lowercase, singular, no brand, size or cooking detail, e.g. 'ice cream', 'white rice', 'milk', 'chicken breast')
- category: the closest allowed category
- fiber_g, calcium_mg, vitamin_k_mcg for the item's portion, using typical food-composition values (count dairy, fortified foods, small-boned fish, leafy greens, seaweed and natto for calcium and vitamin K).
The meal's existing totals were estimated earlier; split them across the items where they look right, and correct them where they clearly don't. Give your single best estimate; never leave fields empty.`,
    output_config: { effort, format: betaZodOutputFormat(Details) },
    messages: [{ role: "user", content: `Meal: ${meal.title}
${meal.note ? `User's note: ${meal.note}\n` : ""}Existing meal totals: fiber ${meal.fiber_g ?? "unknown"} g, calcium ${meal.calcium_mg ?? "unknown"} mg, vitamin K ${meal.vitamin_k_mcg ?? "unknown"} µg
Items (JSON): ${JSON.stringify(meal.items.map(({ name, portion, calories, protein_g, carbs_g, fat_g }) => ({ name, portion, calories, protein_g, carbs_g, fat_g })))}` }],
  }).catch(badJson);
  assertSchema(response);
  if (response.stop_reason === "refusal") throw new Error("The model declined");
  if (response.stop_reason === "max_tokens") throw new Error("The reply was cut off");
  const parsed = response.parsed_output;
  if (!parsed) throw new Error(`Could not parse item details (stop_reason: ${response.stop_reason})`);
  if (parsed.items.length !== meal.items.length) throw new Error(`Got details for ${parsed.items.length} items, expected ${meal.items.length}`);
  return parsed.items.map((d) => ({ ...d, food: d.food.trim().toLowerCase(), fiber_g: r1(d.fiber_g), calcium_mg: r0(d.calcium_mg), vitamin_k_mcg: r0(d.vitamin_k_mcg) }));
}

const MyFoodEstimate = ItemBase.omit({ portion: true }).extend({
  unit: z.string().describe("What one unit is, e.g. '1 slice (6-slice loaf)', '1 pack (110 g)', '1 bottle (500 ml)', '100 g', '100 ml'"),
  aliases: z.string().describe("Comma-separated other names the user might use for it in a note, e.g. 'toast, shokupan'; empty string if none"),
  notes: z.string().describe("One sentence on where the numbers come from (label, typical values) and any assumption"),
});
export type MyFoodDraft = Omit<z.infer<typeof MyFoodEstimate>, "category"> & { category: string; model: string };

const MY_FOOD_SYSTEM = `You fill in a personal food library entry: one food the user eats often, with nutrition per unit. You get photos (the food, its package or its nutrition label) and/or the user's name or description for it.

- name: a short display name the user will recognize; keep the user's name if they gave one.
- unit: one natural unit for this food: a piece, slice, pack, bottle or serving as sold, with its weight (or volume, for drinks) in parentheses when known, e.g. "1 pack (110 g)" or "1 bottle (500 ml)". Use "100 g" (or "100 ml" for liquids) only for foods that are measured rather than counted. If the user's description says what a unit is, use that.
- All numbers are for exactly one unit. Read a visible nutrition label and convert from its basis (per serving, per 100 g or 100 ml, per package) to one unit; otherwise use typical food-composition or brand values.
- food: a short generic name for grouping (lowercase, singular, no brand), and category: the closest allowed category.
- For calcium and vitamin K, use the label when it lists them, else typical values (dairy, fortified foods, small-boned fish, leafy greens, natto).
- When the user's habits are listed, use the ones about this food (for example how much they usually have at once) to choose the unit. A nutrition label's numbers beat a habit.
- Give your single best estimate for every number; never leave fields empty.`;

/** A draft "My foods" entry (not saved) from photos and/or the user's name or description of the food. */
export async function estimateMyFood(env: Env, input: { images: Photo[]; name?: string; description?: string; userId?: string }, opts: EstimateOptions = {}): Promise<MyFoodDraft> {
  const { images, name, description } = input;
  if (images.length > MAX_PHOTOS) throw new Error(`At most ${MAX_PHOTOS} photos`);
  if (!images.length && !name && !description) throw new Error("Need a photo, a name or a description");
  if (env.MOCK_ESTIMATE === "1") {
    return { name: name || "Salad chicken", aliases: "", unit: "1 pack (110 g)", food: "chicken breast", category: "meat", calories: 121, protein_g: 26,
      carbs_g: 0.5, fat_g: 1.7, fiber_g: 0, calcium_mg: 6, vitamin_k_mcg: 0, notes: `Mock estimate from ${images.length} photo(s).`, model: "mock" };
  }
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  images.forEach((img, i) => {
    if (images.length > 1) content.push({ type: "text", text: `Photo ${i + 1}:` });
    content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.base64 } });
  });
  const lines: string[] = [];
  if (name) lines.push(`User's name for this food: ${name}`);
  if (description) lines.push(`User's description: ${description}`);
  lines.push(images.length ? "Fill in the library entry for the food in the photo(s)." : "Fill in the library entry for this food.");
  content.push({ type: "text", text: lines.join("\n\n") });

  const [slugs, habits] = await Promise.all([loadCategories(env).then((cs) => cs.map((c) => c.slug)), input.userId ? listHabits(env, input.userId) : []]);
  const { effort = "medium", ...clientOpts } = opts;
  const response = await client(env, clientOpts).beta.messages.parse({
    ...fallback(),
    model: model(env),
    max_tokens: 8000,
    system: buildSystem(MY_FOOD_SYSTEM, userContext(habits)),
    output_config: { effort, format: betaZodOutputFormat(MyFoodEstimate.extend({ category: categoryEnum(slugs) })) },
    messages: [{ role: "user", content }],
  }).catch(badJson);
  assertSchema(response);
  if (response.stop_reason === "refusal") throw new Error("The model declined to estimate this food");
  if (response.stop_reason === "max_tokens") throw new Error("The estimate was cut off. Try a shorter description.");
  const p = response.parsed_output;
  if (!p) throw new Error(`Could not parse estimate (stop_reason: ${response.stop_reason})`);
  return { ...roundAll(p), name: name || p.name.trim(), food: p.food.trim().toLowerCase() || p.name.trim().toLowerCase(), model: response.model };
}
