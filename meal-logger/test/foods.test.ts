// Per-item details and the foods queries (web API and the /ask tool), against local D1 with the mock estimator.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import { runTool } from "../src/discord/chat";
import type { Env } from "../src/env";
import { type MealEstimate, normalize } from "../src/estimate";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let userId: string;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "runner@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const req = (path: string, init: RequestInit = {}) => app.request(`https://app.test${path}`, init, env);
const log = async (note: string, iso: string) => {
  const f = new FormData(); f.append("note", note); f.append("eaten_at", iso);
  return (await req("/api/meals", { method: "POST", body: f })).json<any>();
};
const foods = (q: Record<string, string>) =>
  req(`/api/foods?${new URLSearchParams({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-08T00:00:00.000Z", ...q })}`);

describe("per-item details", () => {
  it("sums item fiber, calcium and vitamin K into the meal and tidies food names", () => {
    const item = { name: "Latte", food: " Milk ", category: "drinks", portion: "1 cup", calories: 120, protein_g: 6, carbs_g: 9, fat_g: 6 };
    const e = normalize({
      title: "x", calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0, confidence: "low", notes: "", eaten_at_local: "",
      items: [{ ...item, fiber_g: 0.04, calcium_mg: 250.4, vitamin_k_mcg: 0.6 }, { ...item, food: "", name: "Kale Salad", fiber_g: 2.55, calcium_mg: 90, vitamin_k_mcg: 400 }],
    } satisfies MealEstimate);
    expect(e.items.map((i) => i.food)).toEqual(["milk", "kale salad"]);
    expect([e.fiber_g, e.calcium_mg, e.vitamin_k_mcg, e.calories]).toEqual([2.6, 340, 401, 240]); // items are rounded first: 0.6 -> 1
  });
});

describe("/api/foods", () => {
  it("ranks foods and categories, looks up a food, and counts items without a value", async () => {
    const a = await log("lunch", "2026-12-02T12:00:00.000Z");
    await log("dinner", "2026-12-03T19:00:00.000Z");
    userId = a.user_id;
    expect(a.items[0]).toMatchObject({ food: "chicken breast", category: "meat", calcium_mg: 10 });
    expect(a).toMatchObject({ fiber_g: 5, calcium_mg: 80, vitamin_k_mcg: 95 });
    // Logged before per-item details: no food, category or calcium on the item.
    await env.DB.prepare("INSERT INTO meals (id, user_id, eaten_at, calories, items_json) VALUES ('old', ?, '2026-12-04T08:00:00.000Z', 300, ?)")
      .bind(userId, JSON.stringify([{ name: "Vanilla Ice Cream", portion: "1 cup", calories: 300, protein_g: 5, carbs_g: 30, fat_g: 16 }])).run();
    // Outside the range.
    await log("old dinner", "2026-11-20T19:00:00.000Z");

    const ca = await (await foods({ nutrient: "calcium_mg", limit: "2" })).json<any>();
    expect(ca).toMatchObject({ total: 160, items: 7, missing: 1 });
    expect(ca.rows).toEqual([
      { key: "broccoli", label: "broccoli", category: "vegetables", category_label: "Vegetables", items: 2, meals: 2, value: 120, share: 75 },
      expect.objectContaining({ value: 20, share: 12.5 }),
    ]);

    const cats = await (await foods({ group: "category" })).json<any>();
    expect(cats.total).toBe(1316);
    expect(cats.rows.map((r: any) => [r.label, r.value])).toEqual([["Meat & poultry", 496], ["Rice, grains & noodles", 410], ["Uncategorized", 300], ["Vegetables", 110]]);

    // Search matches the item name when there is no generic food name; % and _ are literal.
    const ice = await (await foods({ search: "ICE CREAM" })).json<any>();
    expect(ice.matched).toEqual({ value: 300, items: 1, meals: 1, share: 22.8 });
    expect(ice.rows.map((r: any) => r.key)).toEqual(["vanilla ice cream"]);
    expect((await (await foods({ search: "%" })).json<any>()).matched.items).toBe(0);
  });

  it("rejects bad queries", async () => {
    expect((await foods({ nutrient: "sugar" })).status).toBe(400);
    expect((await foods({ group: "brand" })).status).toBe(400);
    expect((await foods({ limit: "0" })).status).toBe(400);
    expect((await req("/api/foods?nutrient=calories")).status).toBe(400);
  });
});

describe("food_stats tool", () => {
  it("answers for the caller only", async () => {
    await env.DB.prepare("INSERT INTO users (id, email) VALUES ('other', 'other@example.com')").run();
    await env.DB.prepare("INSERT INTO meals (id, user_id, eaten_at, calories, items_json) VALUES ('theirs', 'other', '2026-12-04T08:00:00.000Z', 900, ?)")
      .bind(JSON.stringify([{ name: "Cake", food: "cake", category: "dessert", portion: "1", calories: 900, protein_g: 5, carbs_g: 100, fat_g: 40 }])).run();
    const input = { from_date: "2026-12-01", to_date: "2026-12-07", nutrient: "calories", group_by: "food", search: "", limit: 3 };
    const out: any = await runTool(env, userId, "food_stats", input);
    expect(out.total).toBe(1316);
    expect(out.rows.map((r: any) => r.key)).toEqual(["chicken breast", "white rice", "vanilla ice cream"]);
    const theirs: any = await runTool(env, "other", "food_stats", { ...input, search: "cake" });
    expect(theirs.matched).toMatchObject({ value: 900, share: 100 });
    await expect(runTool(env, userId, "food_stats", { ...input, nutrient: "sugar" })).rejects.toThrow("nutrient");

    const listed: any = await runTool(env, userId, "list_meals", { from_date: "2026-12-02", to_date: "2026-12-02", include_items: true });
    expect(listed.meals[0].items.map((i: any) => i.food)).toEqual(["chicken breast", "white rice", "broccoli"]);
  });
});

describe("photos", () => {
  // A 1x1 PNG; the mock estimator never looks at it.
  const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  const photo = () => new File([PNG], "meal.png", { type: "image/png" });
  const form = (fields: Record<string, string>, photos: number) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    for (let i = 0; i < photos; i++) f.append("photo", photo());
    return { method: "POST", body: f };
  };

  it("logs a meal from several photos and adds photos to an existing meal", async () => {
    const res = await req("/api/meals", form({ eaten_at: "2026-12-06T08:00:00.000Z" }, 3));
    expect(res.status).toBe(201);
    const meal = await res.json<any>();
    expect(meal.items.length).toBe(3);

    const added = await (await req(`/api/meals/${meal.id}/revise`, form({ correction: "" }, 2))).json<any>();
    expect(added.items.map((i: any) => i.name)).toContain("Added from photo 2");
    expect(added.calories).toBe(meal.calories + 200);
    const edit = await env.DB.prepare("SELECT reason FROM meal_edits WHERE meal_id = ? ORDER BY id DESC").bind(meal.id).first<{ reason: string }>();
    expect(edit?.reason).toBe("added 2 photos");

    // JSON corrections still work; an empty revise is refused.
    expect((await req(`/api/meals/${meal.id}/revise`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ correction: "half" }) })).status).toBe(200);
    expect((await req(`/api/meals/${meal.id}/revise`, form({ correction: " " }, 0))).status).toBe(400);
  });

  it("refuses too many photos or the wrong type", async () => {
    expect((await req("/api/meals", form({}, 9))).status).toBe(400);
    const f = new FormData(); f.append("photo", new File(["hi"], "x.txt", { type: "text/plain" }));
    expect((await req("/api/meals", { method: "POST", body: f })).status).toBe(400);
  });
});
