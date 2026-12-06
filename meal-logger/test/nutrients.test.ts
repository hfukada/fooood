// Calcium, vitamin K and goals through the web API, against local D1 with the mock estimator.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import app from "../src/index";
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

  it("saves goals and rejects negatives", async () => {
    const res = await req("/api/me/goals", json("PUT", { calcium_goal_mg: 1000, vitamin_k_goal_mcg: "120", fiber_goal_g: "" }));
    expect(await res.json()).toMatchObject({ calcium_goal_mg: 1000, vitamin_k_goal_mcg: 120, fiber_goal_g: null });
    expect((await req("/api/me/goals", json("PUT", { calcium_goal_mg: -1 }))).status).toBe(400);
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
