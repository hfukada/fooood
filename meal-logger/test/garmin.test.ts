// Garmin link against local D1, with Garmin's API faked: key check, encrypted storage, sync, averages, unlink.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { activity, addDays, connectGarmin, decryptKey, disconnectGarmin, syncUser } from "../src/garmin";
import { autoShift, listDayGoals, setDayGoals } from "../src/daygoals";
import { localDate } from "../src/time";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let userId: string;
const KEY = "good-key-123";
const today = localDate(new Date(), "UTC");

/** Fake Garmin: accepts KEY; every day has 10k steps and 600 active kcal, except 3 days ago (watch off) and 5 days ago (long run, 1600). */
const calls: string[] = [];
const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  calls.push(url);
  const auth = new Headers(init?.headers).get("Authorization") ?? "";
  if (url.includes("/token")) return auth === `ApiKey ${KEY}` ? new Response("tok") : new Response("no", { status: 401 });
  if (auth !== "Bearer tok") return new Response("no", { status: 401 });
  const date = new URL(url).searchParams.get("calendarDate")!;
  const off = date === addDays(today, -3), long = date === addDays(today, -5);
  const active = off ? 0 : long ? 1600 : 600;
  return Response.json({ totalKilocalories: 1900 + active, activeKilocalories: active, bmrKilocalories: 1900, totalSteps: off ? null : 10000 });
}) as typeof fetch;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "garmin@example.com", TIMEZONE: "UTC", GARMIN_KEY_SECRET: "garmin-secret-garmin-secret-garmin" };
  await env.DB.exec("DELETE FROM garmin_days; DELETE FROM garmin_accounts; DELETE FROM day_goals; DELETE FROM meal_photos; DELETE FROM habits; DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
  const me = await (await app.request("https://app.test/api/me", {}, env)).json<any>();
  expect(me.garmin).toEqual({ connected: false, activity: null });
  userId = me.id;
}, 30000);
afterAll(async () => proxy?.dispose());

describe("garmin link", () => {
  it("refuses a key Garmin rejects, and stores nothing", async () => {
    await expect(connectGarmin(env, userId, "bad-key", "UTC", fakeFetch)).rejects.toThrow(/didn't accept/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM garmin_accounts").first("n")).toBe(0);
  });

  it("stores the key encrypted, pulls 4 weeks, and averages worn days only", async () => {
    const fetched = await connectGarmin(env, userId, KEY, "UTC", fakeFetch);
    expect(fetched).toBe(15); // today and the 14 days before
    const row = await env.DB.prepare("SELECT key_enc FROM garmin_accounts WHERE user_id = ?").bind(userId).first<{ key_enc: string }>();
    expect(row!.key_enc).not.toContain(KEY);
    expect(await decryptKey(env, userId, row!.key_enc)).toBe(KEY);
    // Bound to the user: the same ciphertext doesn't open for anyone else, nor under another secret.
    await expect(decryptKey(env, "someone-else", row!.key_enc)).rejects.toThrow(/can't be read/);
    await expect(decryptKey({ ...env, GARMIN_KEY_SECRET: "other" }, userId, row!.key_enc)).rejects.toThrow(/can't be read/);
    // 14 complete days, one without the watch; today (partial) is left out. (12 × 600 + 1600) / 13 = 677.
    expect(await activity(env, userId, today)).toMatchObject({ active_kcal: 677, total_kcal: 2577, days: 13 });

    const me = await (await app.request("https://app.test/api/me", {}, env)).json<any>();
    expect(me.garmin).toMatchObject({ connected: true, last_error: null, activity: { days: 13 } });
    expect(JSON.stringify(me)).not.toContain("key_enc");
  }, 30000);

  it("shifts calories and carbs per day from the burn; hand-set changes win per nutrient", async () => {
    const user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<any>());
    await env.DB.prepare("UPDATE users SET goals_json = ? WHERE id = ?").bind(JSON.stringify({ calories: { min: 2250, max: 2500 }, carbs_g: { min: 300, max: 400 } }), userId).run();
    user.goals_json = JSON.stringify({ calories: { min: 2250, max: 2500 }, carbs_g: { min: 300, max: 400 } });
    const days = new Map((await listDayGoals(env, user, "UTC")).map((d) => [d.date, d]));
    const long = days.get(addDays(today, -5))!;
    // 0.75 × (1600 − 677) = 692 -> 690 kcal; carbs 690 / 4 = 172.5 -> 175 g.
    expect(long.changes).toEqual({ calories: { shift: 690 }, carbs_g: { shift: 175 } });
    expect(long.goals.calories).toEqual({ min: 2940, max: 3190 });
    expect(long.garmin).toEqual({ active_kcal: 1600, baseline_kcal: 677, shift_kcal: 690 });
    expect(days.get(addDays(today, -1))!.changes.calories).toEqual({ shift: -60 }); // 0.75 × (600 − 677)
    expect(days.has(addDays(today, -3))).toBe(false); // watch off: no shift
    expect(days.has(today)).toBe(false); // today below average so far: never shifts down

    const kept = await setDayGoals(env, user, "UTC", addDays(today, -5), { calories: { shift: 0 } });
    expect(kept!.changes).toEqual({ calories: { shift: 0 }, carbs_g: { shift: 175 } });
    const back = await setDayGoals(env, user, "UTC", addDays(today, -5), { calories: null });
    expect(back!.changes.calories).toEqual({ shift: 690 });
    expect(back!.manual).toBeNull();

    expect([autoShift(3000, 500, false), autoShift(0, 1500, false), autoShift(900, 500, true), autoShift(100, 500, true)]).toEqual([800, -800, 300, 0]);
  });

  it("re-syncs only the last two days once the window is filled", async () => {
    calls.length = 0;
    expect(await syncUser(env, userId, "UTC", fakeFetch)).toBe(2);
    expect(calls.filter((u) => u.includes("calendarDate"))).toHaveLength(2);
  }, 30000);

  it("retries a 504 instead of failing the sync", async () => {
    let failed = 0;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("calendarDate") && failed++ === 0) return new Response("gateway timeout", { status: 504 });
      return fakeFetch(input, init);
    }) as typeof fetch;
    expect(await syncUser(env, userId, "UTC", flaky)).toBe(2);
    expect(failed).toBeGreaterThan(1);
  }, 30000);

  it("calculates ranges from the measured burn", async () => {
    const res = await app.request("https://app.test/api/goals/suggest", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ weight_kg: 63, height_cm: 180, age: 34, sex: "male", training_hours_week: 5 }),
    }, env);
    const s = await res.json<any>();
    expect(s.maintenance_kcal).toBe(2590); // 1590 × 1.2 + 677
    expect(s.basis.calories).toMatch(/Garmin active 677/);
  });

  it("forgets the key and the days on unlink", async () => {
    await disconnectGarmin(env, userId);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM garmin_days WHERE user_id = ?").bind(userId).first("n")).toBe(0);
    await expect(syncUser(env, userId, "UTC", fakeFetch)).rejects.toThrow(/isn't connected/);
  });
});
