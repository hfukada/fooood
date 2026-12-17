// Meal photos: stored with log and revise, listed on meals, served per user, deleted with the meal and after PHOTO_DAYS.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { MAX_STORED_BYTES, PHOTO_DAYS, purgeOldPhotos } from "../src/photos";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "photos@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM meal_photos; DELETE FROM habits; DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

type Meal = { id: string; photos: string[] };
const req = (path: string, init: RequestInit = {}, e = env) => app.request(`https://app.test${path}`, init, e);
const jpeg = (fill: number, size = 64) => new Blob([new Uint8Array(size).fill(fill)], { type: "image/jpeg" });
const form = (fields: Record<string, string>, ...photos: Blob[]) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  photos.forEach((p, i) => fd.append("photo", p, `p${i}.jpg`));
  return { method: "POST", body: fd };
};
const DAY = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" };
const listed = async () => (await (await req(`/api/meals?from=${DAY.from}&to=${DAY.to}`)).json<Meal[]>());

describe("meal photos", () => {
  let meal: Meal;

  it("stores logged photos and lists them on the meal", async () => {
    const res = await req("/api/meals", form({ note: "toast", eaten_at: "2026-12-01T08:00:00.000Z" }, jpeg(1), jpeg(2)));
    expect(res.status).toBe(201);
    meal = await res.json<Meal>();
    expect(meal.photos).toHaveLength(2);
    expect((await listed()).find((m) => m.id === meal.id)?.photos).toEqual(meal.photos);

    const p = await req(`/api/photos/${meal.photos[1]}`);
    expect(p.status).toBe(200);
    expect(p.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await p.arrayBuffer())).toEqual(new Uint8Array(64).fill(2));
  });

  it("serves a photo only to its owner", async () => {
    expect((await req(`/api/photos/${meal.photos[0]}`, {}, { ...env, DEV_USER_EMAIL: "other@example.com" })).status).toBe(404);
  });

  it("adds photos from a revise, after the earlier ones", async () => {
    const r = await req(`/api/meals/${meal.id}/revise`, form({ correction: "" }, jpeg(3)));
    expect(r.status).toBe(200);
    const revised = await r.json<Meal>();
    expect(revised.photos.slice(0, 2)).toEqual(meal.photos);
    expect(revised.photos).toHaveLength(3);
    meal = revised;
  });

  it("uses but does not keep a photo over MAX_STORED_BYTES", async () => {
    const res = await req("/api/meals", form({ note: "big", eaten_at: "2026-12-01T09:00:00.000Z" }, jpeg(4, MAX_STORED_BYTES + 1)));
    expect(res.status).toBe(201);
    expect((await res.json<Meal>()).photos).toEqual([]);
  });

  it(`purges photos older than ${PHOTO_DAYS} days and keeps the meal`, async () => {
    expect(await purgeOldPhotos(env, new Date(Date.now() + (PHOTO_DAYS - 1) * 86_400_000))).toBe(0);
    expect(await purgeOldPhotos(env, new Date(Date.now() + (PHOTO_DAYS + 1) * 86_400_000))).toBe(3);
    const m = (await listed()).find((x) => x.id === meal.id);
    expect(m?.photos).toEqual([]);
    expect((await req(`/api/photos/${meal.photos[0]}`)).status).toBe(404);
  });

  it("deletes a meal's photos with the meal", async () => {
    const m = await (await req("/api/meals", form({ note: "egg", eaten_at: "2026-12-01T10:00:00.000Z" }, jpeg(5)))).json<Meal>();
    expect((await req(`/api/meals/${m.id}`, { method: "DELETE" })).status).toBeLessThan(300);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM meal_photos WHERE meal_id = ?").bind(m.id).first("n")).toBe(0);
  });
});
