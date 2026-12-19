// Copy a recent meal: /api/meals/recent lists the last 3 days, then older meals in an hour window; /copy logs it again as is.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "recent@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM meal_photos; DELETE FROM habits; DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

type Meal = { id: string; title: string; eaten_at: string; calories: number; items: unknown[]; photos: string[] };
const req = (path: string, init: RequestInit = {}) => app.request(`https://app.test${path}`, init, env);
const ago = (days: number, utcHour: number) => { const d = new Date(Date.now() - days * 864e5); d.setUTCHours(utcHour, 0, 0, 0); return d.toISOString(); };
const log = async (note: string, eatenAt: string) => {
  const fd = new FormData(); fd.append("note", note); fd.append("eaten_at", eatenAt);
  const m = await (await req("/api/meals", { method: "POST", body: fd })).json<Meal>();
  // The mock estimator gives every meal the same title; set one per note.
  return (await req(`/api/meals/${m.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: note }),
  })).json<Meal>();
};
const recent = async (from: number, to: number, tz = 0) =>
  (await req(`/api/meals/recent?from_hour=${from}&to_hour=${to}&tz_offset_min=${tz}`)).json<Meal[]>();

describe("copy a recent meal", () => {
  let oatsNew: Meal;

  beforeAll(async () => {
    await log("ramen", ago(1, 23));
    await log("salad", ago(1, 12));
    await log("oatmeal", ago(6, 7));
    oatsNew = await log("oatmeal", ago(5, 8));
    await log("toast", ago(7, 9));
    await log("curry", ago(10, 12)); // lunch, not breakfast
    await log("noodles", ago(6, 23)); // late night
    await log("old toast", ago(120, 8)); // older than 90 days
  });

  it("lists the last 3 days at any time, then older meals in the window; latest of each title", async () => {
    const list = await recent(5, 11);
    expect(list.map((m) => m.title)).toEqual(["ramen", "salad", "oatmeal", "toast"]);
    expect(list[2].id).toBe(oatsNew.id);
  });

  it("wraps windows past midnight and applies the zone offset", async () => {
    expect((await recent(22, 5)).map((m) => m.title)).toEqual(["ramen", "salad", "noodles"]);
    // 23:00 UTC is 08:00 in Tokyo (+540): breakfast there.
    expect((await recent(5, 11, 540)).map((m) => m.title)).toEqual(["ramen", "salad", "noodles"]); // the oatmeal and toast (07-09 UTC) are afternoon there
  });

  it("rejects bad parameters", async () => {
    expect((await req("/api/meals/recent?from_hour=5")).status).toBe(400);
  });

  it("copies a meal at the given time without re-estimating", async () => {
    const at = new Date().toISOString();
    const res = await req(`/api/meals/${oatsNew.id}/copy`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ eaten_at: at }),
    });
    expect(res.status).toBe(201);
    const copy = await res.json<Meal>();
    expect(copy.id).not.toBe(oatsNew.id);
    expect(copy.eaten_at).toBe(at);
    expect({ t: copy.title, c: copy.calories, i: copy.items }).toEqual({ t: oatsNew.title, c: oatsNew.calories, i: oatsNew.items });
    expect(copy.photos).toEqual([]);
  });

  it("404s for an unknown meal", async () => {
    expect((await req("/api/meals/nope/copy", { method: "POST" })).status).toBe(404);
  });
});
