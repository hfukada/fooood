// "Log meal" retries: the same client_key logs one meal, concurrent or after the fact; a failed attempt can be retried.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { logOnce } from "../src/submissions";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "submit@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM meal_submissions; DELETE FROM meal_photos; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const logMeal = (key?: string) => {
  const fd = new FormData();
  fd.append("note", "toast and eggs");
  if (key) fd.append("client_key", key);
  return app.request("https://app.test/api/meals", { method: "POST", body: fd }, env);
};
const count = async () => Number(await env.DB.prepare("SELECT COUNT(*) AS n FROM meals").first("n"));

describe("POST /api/meals with client_key", () => {
  it("logs once for concurrent and later retries", async () => {
    const before = await count();
    const [a, b] = await Promise.all([logMeal("key-aaaaaaaa"), logMeal("key-aaaaaaaa")]);
    const later = await logMeal("key-aaaaaaaa");
    const ids = await Promise.all([a, b, later].map(async (r) => (await r.json<any>()).id));
    expect(new Set(ids).size).toBe(1);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(later.status).toBe(200);
    expect(await count()).toBe(before + 1);
  });

  it("logs separately for a new key or none", async () => {
    const before = await count();
    await logMeal("key-bbbbbbbb");
    await logMeal();
    expect(await count()).toBe(before + 2);
  });

  it("releases the key when logging fails, so a retry runs", async () => {
    const me = await (await app.request("https://app.test/api/me", {}, env)).json<any>();
    await expect(logOnce(env, me.id, "key-cccccccc", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await logOnce(env, me.id, "key-cccccccc", async () => "meal-1")).toEqual({ mealId: "meal-1", created: true });
  });
});
