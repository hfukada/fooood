// Eating habits: CRUD API, limits, per-user scoping, and the cached system prompt layout estimates use.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";
import { buildSystem, userContext } from "../src/estimate";
import { type Habit, MAX_HABITS } from "../src/habits";
import type { MyFood } from "../src/myfoods";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = { ...proxy.env, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "habits@example.com", MOCK_ESTIMATE: "1", TIMEZONE: "UTC" };
  await env.DB.exec("DELETE FROM habits; DELETE FROM my_foods; DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

const req = (path: string, init: RequestInit = {}, e = env) => app.request(`https://app.test${path}`, init, e);
const post = (text: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
const list = async (e = env) => (await (await req("/api/habits", {}, e)).json<{ habits: Habit[] }>()).habits;

describe("/api/habits", () => {
  it("adds in order, trims, rejects bad input, scopes per user and deletes", async () => {
    const a = await req("/api/habits", post("  I use very   little dressing "));
    expect(a.status).toBe(201);
    const first = await a.json<Habit>();
    expect(first.text).toBe("I use very little dressing");
    await req("/api/habits", post("A spoonful of yogurt is 25 g"));
    expect((await list()).map((h) => h.text)).toEqual(["I use very little dressing", "A spoonful of yogurt is 25 g"]);

    expect((await req("/api/habits", post(""))).status).toBe(400);
    expect((await req("/api/habits", post("x".repeat(151)))).status).toBe(400);
    expect((await req("/api/habits", post(42))).status).toBe(400);

    const other = { ...env, DEV_USER_EMAIL: "someone-else@example.com" };
    expect(await list(other)).toEqual([]);
    expect((await req(`/api/habits/${first.id}`, { method: "DELETE" }, other)).status).toBe(404);

    expect((await req(`/api/habits/${first.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await list()).map((h) => h.text)).toEqual(["A spoonful of yogurt is 25 g"]);
    expect((await req(`/api/habits/${first.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it(`caps a user at ${MAX_HABITS} habits`, async () => {
    const have = (await list()).length;
    for (let i = have; i < MAX_HABITS; i++) expect((await req("/api/habits", post(`habit ${i}`))).status).toBe(201);
    const over = await req("/api/habits", post("one too many"));
    expect(over.status).toBe(400);
    expect((await over.json<{ error: string }>()).error).toMatch(/remove one/);
  });
});

describe("estimate system prompt", () => {
  const food = { id: "f1", name: "Toast", aliases: "", unit: "1 slice", food: "white bread", category: "bread",
    calories: 160, protein_g: 5, carbs_g: 28, fat_g: 2.6, fiber_g: 1.4, calcium_mg: 13, vitamin_k_mcg: 0 } satisfies MyFood;

  it("puts the app prompt first (1 h, shared) and the user's habits and foods second (5 min)", () => {
    const sys = buildSystem("APP", userContext([{ id: "h1", text: "light dressing" }], [food]));
    expect(sys).toHaveLength(2);
    expect(sys[0]).toEqual({ type: "text", text: "APP", cache_control: { type: "ephemeral", ttl: "1h" } });
    expect(sys[1].cache_control).toEqual({ type: "ephemeral" });
    expect(sys[1].text).toMatch(/^User's habits:\n- light dressing\n\nUser's own foods \(JSON, values per unit\): \[/);
  });

  it("is byte-identical for the same user data and leaves out an empty user block", () => {
    const habits = [{ id: "h1", text: "a" }, { id: "h2", text: "b" }];
    expect(JSON.stringify(buildSystem("APP", userContext(habits, [food])))).toBe(JSON.stringify(buildSystem("APP", userContext(habits, [food]))));
    expect(buildSystem("APP", userContext([], []))).toHaveLength(1);
  });
});
