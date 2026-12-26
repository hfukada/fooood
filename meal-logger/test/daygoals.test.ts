// One-day goal changes: the pure helpers, and the web API (read by the app, written by agents and scripts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { applyChanges, parseDayChanges } from "../src/daygoals";
import { summarize } from "../src/stats";

describe("day goal helpers", () => {
  const base = { calories: { min: 2250, max: 2500 }, calcium_mg: { min: 1000, max: null } };
  it("shifts both ends, keeps open ends open, never below 0, and replaces ranges", () => {
    expect(applyChanges(base, { calories: { shift: 700 }, calcium_mg: { shift: -2000 } })).toEqual({
      calories: { min: 2950, max: 3200 }, calcium_mg: { min: 0, max: null },
    });
    expect(applyChanges(base, { carbs_g: { shift: 100 } })).toEqual(base); // nothing to shift
    expect(applyChanges(base, { carbs_g: { min: 450, max: null } }).carbs_g).toEqual({ min: 450, max: null });
  });
  it("rejects bad changes", () => {
    expect(() => parseDayChanges({ calories: { shift: "a" } })).toThrow(/shift/);
    expect(() => parseDayChanges({ calories: { shift: 1, min: 2 } })).toThrow(/not both/);
    expect(() => parseDayChanges({ calories: { min: 3, max: 2 } })).toThrow(/Low is above high/);
    expect(() => parseDayChanges({ calories: {} })).toThrow();
    expect(parseDayChanges({ calories: null, bogus: { shift: 1 } })).toEqual({ calories: null });
  });
  it("judges each day against its own range", () => {
    const day = (date: string, calories: number) => ({ date, meals: 1, calories, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, calcium_mg: 0, vitamin_k_mcg: 0 });
    const s = summarize([day("2026-12-01", 3000), day("2026-12-02", 3000)], { calories: { min: 2250, max: 2500 } },
      new Map([["2026-12-01", { calories: { min: 2900, max: 3200 } }]]));
    expect(s.nutrients.calories).toMatchObject({ within: 1, above: 1, below: 0, adjusted_days: 1 });
  });
});

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "daygoals@example.com", MOCK_ESTIMATE: "1" };
  await env.DB.exec("DELETE FROM day_goals; DELETE FROM meal_photos; DELETE FROM habits; DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const req = (path: string, init: RequestInit = {}) => app.request(`https://app.test${path}`, init, env);
const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("/api/day-goals", () => {
  it("sets, merges, lists and clears one day's changes", async () => {
    await req("/api/me/settings", json("PUT", { profile: {}, goals: { calories: { min: 2250, max: 2500 } } }));
    const set = await req("/api/day-goals/2026-12-27", json("PUT", { goals: { calories: { shift: 700 } }, note: "30 km long run" }));
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ goals: { calories: { min: 2950, max: 3200 } }, note: "30 km long run" });
    // Note kept when omitted; a second nutrient merges in.
    const merged = await (await req("/api/day-goals/2026-12-27", json("PUT", { goals: { carbs_g: { min: 450, max: null } } }))).json<any>();
    expect(merged).toMatchObject({ note: "30 km long run", changes: { calories: { shift: 700 }, carbs_g: { min: 450, max: null } } });

    const all = await (await req("/api/day-goals")).json<any>();
    expect(all.days.map((d: any) => d.date)).toEqual(["2026-12-27"]);
    expect((await (await req("/api/day-goals?from=2026-12-28")).json<any>()).days).toEqual([]);

    expect((await req("/api/day-goals/2026-13-01", json("PUT", { goals: { calories: { shift: 1 } } }))).status).toBe(400);
    expect((await req("/api/day-goals/2026-12-27", json("PUT", { goals: { calories: { min: 5, max: 1 } } }))).status).toBe(400);
    expect((await req("/api/day-goals/2026-12-27", { method: "DELETE" })).status).toBe(204);
    expect((await req("/api/day-goals/2026-12-27", { method: "DELETE" })).status).toBe(404);
  });
});
