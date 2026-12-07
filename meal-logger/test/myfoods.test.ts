// "My foods" library: CRUD API, per-user scoping, and estimates using exact library values (mock estimator, local D1).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import app from "../src/index";
import type { Env } from "../src/env";
import { applyMyFoods, type MyFood } from "../src/myfoods";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "toast@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const req = (path: string, init: RequestInit = {}, e = env) => app.request(`https://app.test${path}`, init, e);
const json = (method: string, body: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const TOAST = { name: "Shokupan toast", aliases: "toast, shokupan", unit: "1 slice (6-slice loaf)", food: "white bread", category: "bread",
  calories: 160, protein_g: 5.3, carbs_g: 28, fat_g: 2.6, fiber_g: 1.4, calcium_mg: 13, vitamin_k_mcg: 0 };

const base: MyFood = { id: "f1", ...TOAST };

describe("applyMyFoods", () => {
  it("sets matched items to units x per-unit values and strips unmatched library fields", () => {
    const zero = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0 };
    const out = applyMyFoods([
      { ...zero, name: "Toast", food: "toast", category: "other", calories: 999, my_food_id: "f1", my_food_units: 2 },
      { ...zero, name: "Egg", food: "egg", category: "eggs", calories: 70, my_food_id: "", my_food_units: 0 },
      { ...zero, name: "Ghost", food: "x", category: "other", calories: 5, my_food_id: "missing", my_food_units: 1 },
    ], [base]);
    expect(out[0]).toMatchObject({ calories: 320, carbs_g: 56, food: "white bread", category: "bread", my_food_id: "f1", my_food_units: 2 });
    expect(out[1]).not.toHaveProperty("my_food_id");
    expect(out[1].calories).toBe(70);
    expect(out[2]).not.toHaveProperty("my_food_id");
    expect(out[2].calories).toBe(5);
  });
});

describe("/api/my-foods", () => {
  it("creates, lists, updates, rejects duplicates and bad input, and deletes", async () => {
    const created = await req("/api/my-foods", json("POST", TOAST));
    expect(created.status).toBe(201);
    const toast = await created.json<MyFood>();
    expect(toast).toMatchObject({ name: "Shokupan toast", aliases: "toast, shokupan" });

    expect((await req("/api/my-foods", json("POST", { ...TOAST, name: "shokupan TOAST" }))).status).toBe(400);
    expect((await req("/api/my-foods", json("POST", { ...TOAST, name: "x", category: "nope" }))).status).toBe(400);
    expect((await req("/api/my-foods", json("POST", { ...TOAST, name: "x", calories: -1 }))).status).toBe(400);
    expect((await req("/api/my-foods", json("POST", { ...TOAST, unit: "" }))).status).toBe(400);

    const upd = await req(`/api/my-foods/${toast.id}`, json("PUT", { ...TOAST, calories: 158 }));
    expect((await upd.json<MyFood>()).calories).toBe(158);
    await req(`/api/my-foods/${toast.id}`, json("PUT", TOAST));

    const list = await (await req("/api/my-foods")).json<{ foods: MyFood[]; categories: { slug: string }[] }>();
    expect(list.foods.map((f) => f.name)).toEqual(["Shokupan toast"]);
    expect(list.categories.map((c) => c.slug)).toContain("bread");

    // Another user sees none of it and cannot change it.
    const other = { ...env, DEV_USER_EMAIL: "someone@example.com" };
    expect((await (await req("/api/my-foods", {}, other)).json<any>()).foods).toEqual([]);
    expect((await req(`/api/my-foods/${toast.id}`, json("PUT", TOAST), other)).status).toBe(404);
    expect((await req(`/api/my-foods/${toast.id}`, { method: "DELETE" }, other)).status).toBe(404);

    const tmp = await (await req("/api/my-foods", json("POST", { ...TOAST, name: "Temp" }))).json<MyFood>();
    expect((await req(`/api/my-foods/${tmp.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await req(`/api/my-foods/${tmp.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("logs and revises meals with the library's exact values", async () => {
    const f = new FormData(); f.append("note", "2 toast with chicken"); f.append("eaten_at", "2026-12-05T08:00:00.000Z");
    const meal = await (await req("/api/meals", { method: "POST", body: f })).json<any>();
    const toast = meal.items.find((i: any) => i.my_food_id);
    expect(toast).toMatchObject({ name: "Shokupan toast", calories: 320, protein_g: 10.6, category: "bread", my_food_units: 2 });
    expect(meal.items.filter((i: any) => !i.my_food_id).every((i: any) => !("my_food_id" in i))).toBe(true);
    expect(meal.calories).toBe(meal.items.reduce((a: number, i: any) => a + i.calories, 0));

    const rev = await (await req(`/api/meals/${meal.id}/revise`, json("POST", { correction: "it was 3 toast" }))).json<any>();
    expect(rev.items.find((i: any) => i.my_food_id)).toMatchObject({ calories: 480, my_food_units: 3 });
  });
});
