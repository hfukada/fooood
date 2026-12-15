// "My foods" library: CRUD API, per-user scoping, and estimates using exact library values (mock estimator, local D1).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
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

  it("edits one item: scaled or typed numbers, totals follow, optional save to My foods", async () => {
    const f = new FormData(); f.append("note", "chicken and rice"); f.append("eaten_at", "2026-12-05T12:00:00.000Z");
    const meal = await (await req("/api/meals", { method: "POST", body: f })).json<any>();
    const rice = meal.items.findIndex((i: any) => i.food === "white rice");
    const put = (body: unknown) => req(`/api/meals/${meal.id}/items/${rice}`, json("PUT", body));
    const zeros = { fiber_g: null, calcium_mg: null, vitamin_k_mcg: null };

    // Typed numbers; blank nutrients stay as they were. Totals move by the change.
    let r = await (await put({ name: "White rice", portion: "1.5 cup", units: 1.5, calories: 300, protein_g: 6, carbs_g: 66, fat_g: 0.6, ...zeros, library: "drop" })).json<any>();
    expect(r.items[rice]).toMatchObject({ calories: 300, portion: "1.5 cup", fiber_g: 0.6 });
    expect(r.calories).toBe(meal.calories + 300 - 205);
    expect(r.model).toBe("manual");

    // Also save to My foods: per-unit = values / units.
    r = await (await put({ name: "Rice bowl", portion: "2 bowls", units: 2, calories: 500, protein_g: 10, carbs_g: 110, fat_g: 1, ...zeros, library: "save", my_food_unit: "1 bowl" })).json<any>();
    expect(r.my_food).toMatchObject({ name: "Rice bowl", unit: "1 bowl", calories: 250, carbs_g: 55, food: "white rice", category: "grains" });
    expect(r.items[rice]).toMatchObject({ my_food_id: r.my_food.id, my_food_units: 2 });

    // Saving again under the same name updates that entry instead of failing.
    const again = await (await put({ name: "rice bowl", portion: "1 bowl", units: 1, calories: 240, protein_g: 5, carbs_g: 53, fat_g: 0.5, ...zeros, library: "save", my_food_unit: "1 bowl" })).json<any>();
    expect(again.my_food).toMatchObject({ id: r.my_food.id, name: "Rice bowl", calories: 240 });

    // keep: amount change on a library item stays linked; drop removes the link.
    r = await (await put({ name: "Rice bowl", portion: "3 bowls", units: 3, calories: 720, protein_g: 15, carbs_g: 159, fat_g: 1.5, ...zeros, library: "keep" })).json<any>();
    expect(r.items[rice]).toMatchObject({ my_food_id: again.my_food.id, my_food_units: 3 });
    r = await (await put({ name: "Rice bowl", portion: "3 bowls", units: 3, calories: 700, protein_g: 15, carbs_g: 159, fat_g: 1.5, ...zeros, library: "drop" })).json<any>();
    expect(r.items[rice]).not.toHaveProperty("my_food_id");

    expect((await put({ name: "", portion: "", units: 1, library: "drop" })).status).toBe(400);
    expect((await put({ name: "x", portion: "", units: 0, library: "drop" })).status).toBe(400);
    expect((await put({ name: "x", portion: "", units: 1, library: "save" })).status).toBe(400);
    expect((await req(`/api/meals/${meal.id}/items/99`, json("PUT", { name: "x", portion: "", units: 1, library: "drop" }))).status).toBe(404);
  });
});

describe("/api/my-foods/estimate", () => {
  const form = (fields: Record<string, string | Blob>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return { method: "POST", body: fd };
  };
  it("drafts an entry from a photo and name without saving it", async () => {
    const before = (await (await req("/api/my-foods")).json<{ foods: MyFood[] }>()).foods.length;
    const photo = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" });
    const res = await req("/api/my-foods/estimate", form({ photo, name: "Lawson salad chicken", description: "1 pack" }));
    expect(res.status).toBe(200);
    const d = await res.json<MyFood & { notes: string }>();
    expect(d).toMatchObject({ name: "Lawson salad chicken", unit: "1 pack (110 g)", category: "meat" });
    expect(d.notes).toMatch(/1 photo/);
    expect((await (await req("/api/my-foods")).json<{ foods: MyFood[] }>()).foods.length).toBe(before);
  });
  it("rejects an empty request and non-images", async () => {
    expect((await req("/api/my-foods/estimate", form({ description: " " }))).status).toBe(400);
    expect((await req("/api/my-foods/estimate", form({ photo: new Blob(["x"], { type: "text/plain" }) }))).status).toBe(400);
  });
});
