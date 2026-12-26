// Calcium, vitamin K and goals through the web API, against local D1 with the mock estimator.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { normalize } from "../src/estimate";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "runner@example.com", MOCK_ESTIMATE: "1" };
  await env.DB.exec("DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const req = (path: string, init: RequestInit = {}) => app.request(`https://app.test${path}`, init, env);
const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("bone nutrients", () => {
  it("rounds calcium and vitamin K", () => {
    const e = normalize({ title: "x", items: [], calories: 1, protein_g: 1, carbs_g: 1, fat_g: 1, fiber_g: 1, calcium_mg: 312.6, vitamin_k_mcg: -3,
      confidence: "low", notes: "", eaten_at_local: "" });
    expect([e.calcium_mg, e.vitamin_k_mcg]).toEqual([313, 0]);
  });

  it("saves profile and goal ranges, and rejects bad ones", async () => {
    const profile = { weight_kg: "63", height_cm: 170, age: 30, sex: "male", training_hours_week: "", target_weight_kg: null };
    const res = await req("/api/me/settings", json("PUT", { profile, goals: { calcium_mg: { min: 1000, max: "2500" }, fat_g: { min: "", max: "" }, bogus: { min: 1 } } }));
    expect(res.status).toBe(200);
    const me = await res.json<any>();
    expect(me.profile).toEqual({ weight_kg: 63, height_cm: 170, age: 30, sex: "male", training_hours_week: null, everyday_hours_week: null, target_weight_kg: null });
    expect(me.goals).toEqual({ calcium_mg: { min: 1000, max: 2500 } });
    expect(me).not.toHaveProperty("goals_json");
    expect(await (await req("/api/me")).json()).toMatchObject({ goals: { calcium_mg: { min: 1000, max: 2500 } } });

    expect((await req("/api/me/settings", json("PUT", { goals: { calcium_mg: { min: -1 } } }))).status).toBe(400);
    expect((await req("/api/me/settings", json("PUT", { goals: { calcium_mg: { min: 900, max: 800 } } }))).status).toBe(400);
    expect((await req("/api/me/settings", json("PUT", { profile: { weight_kg: 5 } }))).status).toBe(400);
  });

  it("suggests ranges from a profile", async () => {
    const res = await req("/api/goals/suggest", json("POST", { weight_kg: 63, height_cm: 170, age: 30, sex: "male", training_hours_week: 5 }));
    const s = await res.json<any>();
    // Resting 1548 x 1.2 + training 9 x 63 x 5 / 7 = 405  ->  about 2260
    expect(s.maintenance_kcal).toBe(2260);
    expect(s.goals.calories).toEqual({ min: 2150, max: 2400 });
    expect(s.goals.carbs_g).toEqual({ min: 315, max: 440 }); // 5-7 g/kg
    expect(s.goals.protein_g).toEqual({ min: 100, max: 125 }); // 1.6-2.0 g/kg
    expect(s.goals.calcium_mg).toEqual({ min: 1000, max: 2500 });
    expect(s.goals.vitamin_k_mcg).toEqual({ min: 120, max: null });
    expect((await req("/api/goals/suggest", json("POST", { weight_kg: 63 }))).status).toBe(400);
  });

  it("estimates, sums per day and allows hand edits", async () => {
    const at = (iso: string) => { const f = new FormData(); f.append("note", "chicken"); f.append("eaten_at", iso); return { method: "POST", body: f }; };
    const a = await (await req("/api/meals", at("2026-12-04T03:00:00.000Z"))).json<any>();
    await req("/api/meals", at("2026-12-04T10:00:00.000Z"));
    expect(a).toMatchObject({ calcium_mg: 80, vitamin_k_mcg: 95 });

    const patched = await (await req(`/api/meals/${a.id}`, json("PATCH", { calcium_mg: 300 }))).json<any>();
    expect(patched).toMatchObject({ calcium_mg: 300, model: "manual" });

    // A meal from before the migration: no calcium. The day's sum stays NULL only when every meal lacks it.
    await env.DB.prepare("INSERT INTO meals (id, user_id, eaten_at, calories) VALUES ('old', ?, '2026-12-03T03:00:00.000Z', 500)").bind(a.user_id).run();
    const rows = await (await req("/api/summary?from=2026-12-02T15:00:00.000Z&to=2026-12-04T15:00:00.000Z&tz_offset_min=540")).json<any[]>();
    expect(rows).toEqual([
      expect.objectContaining({ day: "2026-12-03", calories: 500, calcium_mg: null }),
      expect.objectContaining({ day: "2026-12-04", meals: 2, calcium_mg: 380, vitamin_k_mcg: 190 }),
    ]);
  });
});
