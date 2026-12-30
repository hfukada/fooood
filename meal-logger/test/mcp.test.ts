// MCP server behind OAuth, end to end against local D1 and KV: register a client, sign in, consent, exchange the code, call tools.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy } from "wrangler";
import worker from "../src/index";
import { createSession } from "../src/auth";
import type { Env } from "../src/env";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
const ORIGIN = "https://app.test";
const REDIRECT = "https://client.test/callback";
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  env = {
    ...proxy.env, PUBLIC_URL: ORIGIN, TIMEZONE: "UTC", DEV_USER_EMAIL: undefined, GOOGLE_CLIENT_ID: "client-id",
    MOCK_ESTIMATE: "1",
    GOOGLE_CLIENT_SECRET: "client-secret", SESSION_SECRET: "test-secret-test-secret-test-secret", ALLOWED_EMAILS: "me@example.com,other@example.com",
  };
  await env.DB.exec("DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM my_foods; DELETE FROM users;");
  await env.DB.prepare(`INSERT INTO users (id, email, name, goals_json) VALUES ('u1', 'me@example.com', 'me', ?), ('u2', 'other@example.com', 'other', NULL)`)
    .bind(JSON.stringify({ calories: { min: 1800, max: 2200 } })).run();
  const meal = (id: string, user: string, at: string, kcal: number, items: unknown[] = []) =>
    env.DB.prepare("INSERT INTO meals (id, user_id, eaten_at, title, calories, protein_g, items_json) VALUES (?, ?, ?, ?, ?, 10, ?)")
      .bind(id, user, at, id, kcal, JSON.stringify(items));
  await env.DB.batch([
    meal("a", "u1", "2026-12-01T08:00:00.000Z", 500, [{ name: "Oatmeal", food: "oatmeal", category: "grains", calories: 500 }]),
    meal("b", "u1", "2026-12-01T19:00:00.000Z", 1000, [{ name: "Steak", food: "steak", category: "meat", calories: 1000 }]),
    meal("c", "u1", "2026-12-02T12:00:00.000Z", 2000, [{ name: "Ramen", food: "ramen", category: "grains", calories: 2000 }]),
    meal("x", "u2", "2026-12-01T12:00:00.000Z", 9999), // someone else's
  ]);
});
afterAll(async () => proxy?.dispose());

const session = (email: string) => createSession(env, email);
const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

/** Runs the whole flow for one user and returns an access token; write: tick "also let it change things". */
async function connect(email: string, write = true): Promise<string> {
  const reg = await call("/oauth/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test <b>agent</b>", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = await reg.json<{ client_id: string }>();

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = `/oauth/authorize?${new URLSearchParams({
    response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256",
    state: "st", scope: "read", resource: `${ORIGIN}/mcp`,
  })}`;

  const signedOut = await call(authorize);
  expect(signedOut.status).toBe(302);
  expect(signedOut.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent(authorize)}`);

  const cookie = `__Host-session=${await session(email)}`;
  const page = await call(authorize, { headers: { cookie } });
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  const body = await page.text();
  expect(body).toContain("Test &#60;b&#62;agent&#60;/b&#62;"); // client-chosen name is escaped
  expect(body).toContain("client.test");
  const handle = body.match(/name="handle" value="([^"]+)"/)![1];
  // Only fields inside the <form> are submitted: the write checkbox must be one of them.
  expect(body.match(/<form[\s\S]*<\/form>/)![0]).toMatch(/<input type="checkbox" name="write" value="1" checked>/);

  const approve = await call("/oauth/authorize", {
    method: "POST",
    headers: { cookie: [cookie, ...cookiesOf(page)].join("; "), "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "approve", ...(write && { write: "1" }) }),
  });
  expect(approve.status).toBe(302);
  const back = new URL(approve.headers.get("location")!);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("st");

  const token = await call("/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, client_id,
      code_verifier: verifier, resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(token.status).toBe(200);
  return (await token.json<{ access_token: string }>()).access_token;
}

let id = 0;
async function rpc(token: string, method: string, params: unknown = {}) {
  const res = await call("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json<{ result: any }>()).result;
}
const tool = async (token: string, name: string, args: unknown = {}) => {
  const r = await rpc(token, "tools/call", { name, arguments: args });
  return { ...r, data: JSON.parse(r.content[0].text) };
};

describe("discovery", () => {
  it("publishes resource and authorization server metadata, and challenges requests without a token", async () => {
    const pr = await (await call("/.well-known/oauth-protected-resource/mcp")).json<any>();
    expect(pr).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    const as = await (await call("/.well-known/oauth-authorization-server")).json<any>();
    expect(as).toMatchObject({ authorization_endpoint: `${ORIGIN}/oauth/authorize`, registration_endpoint: `${ORIGIN}/oauth/register` });
    const res = await call("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("mcp tools", () => {
  let token: string;
  beforeAll(async () => { token = await connect("me@example.com"); });

  const READ = ["daily_totals", "get_meal", "get_profile", "list_day_goals", "list_meals", "list_my_foods", "period_summary", "suggest_goals", "top_foods"];
  const WRITE = ["clear_day_goals", "delete_meal", "delete_my_food", "edit_meal_item", "log_meal", "revise_meal", "save_my_food", "set_day_goals", "update_meal", "update_settings"];

  it("lists only read tools when the user leaves write unticked", async () => {
    const readOnlyToken = await connect("me@example.com", false);
    const { tools } = await rpc(readOnlyToken, "tools/list");
    expect(tools.map((t: any) => t.name).sort()).toEqual(READ);
    expect(tools.every((t: any) => t.annotations.readOnlyHint)).toBe(true);
    expect((await rpc(readOnlyToken, "tools/call", { name: "delete_meal", arguments: { id: "a" } })).isError).toBe(true);
  });

  it("lists write tools, marked as changing data, for a write grant", async () => {
    const { tools } = await rpc(token, "tools/list");
    expect(tools.map((t: any) => t.name).sort()).toEqual([...READ, ...WRITE].sort());
    for (const t of tools) expect(t.annotations.readOnlyHint).toBe(READ.includes(t.name));
    expect(tools.find((t: any) => t.name === "delete_meal").annotations.destructiveHint).toBe(true);
  });

  it("returns only the signed-in user's data", async () => {
    expect((await tool(token, "get_profile")).data).toMatchObject({ email: "me@example.com", timezone: "UTC", goals: { calories: { min: 1800, max: 2200 } } });

    const days = (await tool(token, "daily_totals", { from: "2026-12-01", to: "2026-12-07" })).data.days;
    expect(days.map((d: any) => [d.date, d.meals, d.calories])).toEqual([["2026-12-01", 2, 1500], ["2026-12-02", 1, 2000]]);

    const sum = (await tool(token, "period_summary", { from: "2026-12-01", to: "2026-12-07" })).data;
    expect(sum).toMatchObject({ days_logged: 2, meals: 3 });
    expect(sum.nutrients.calories).toMatchObject({ total: 3500, avg_per_logged_day: 1750, below: 1, within: 1, above: 0 });

    const top = (await tool(token, "top_foods", { from: "2026-12-01", to: "2026-12-07", group: "category" })).data;
    expect(top.rows.map((r: any) => [r.key, r.value])).toEqual([["grains", 2500], ["meat", 1000]]);

    const meals = (await tool(token, "list_meals", { from: "2026-12-01", to: "2026-12-01" })).data.meals;
    expect(meals.map((m: any) => m.id)).toEqual(["a", "b"]);
  });

  it("logs, revises, edits and deletes meals", async () => {
    const logged = (await tool(token, "log_meal", { note: "bowl of soup", eaten_at: "2026-12-03T12:30" })).data;
    expect(logged.meal).toMatchObject({ eaten_at: "2026-12-03T12:30:00.000Z" });
    expect(logged.meal.calories).toBeGreaterThan(0);
    const mid = logged.meal.id;
    expect((await env.DB.prepare("SELECT source, user_id FROM meals WHERE id = ?").bind(mid).first())).toEqual({ source: "mcp", user_id: "u1" });

    const full = logged.meal.calories;
    const revised = (await tool(token, "revise_meal", { id: mid, correction: "only half" })).data.meal;
    expect(revised.calories).toBeLessThan(full);

    const updated = (await tool(token, "update_meal", { id: mid, title: "Soup", calories: 321 })).data;
    expect(updated).toMatchObject({ title: "Soup", calories: 321 });

    const before = (await tool(token, "get_meal", { id: mid })).data;
    const edited = (await tool(token, "edit_meal_item", { id: mid, index: 0, name: "Miso soup", calories: before.items[0].calories + 100 })).data.meal;
    expect(edited.items[0].name).toBe("Miso soup");
    expect(edited.calories).toBe(421);

    expect((await tool(token, "delete_meal", { id: mid })).data).toEqual({ deleted: mid });
    expect((await tool(token, "get_meal", { id: mid })).isError).toBe(true);
    const edits = await env.DB.prepare("SELECT action FROM meal_edits WHERE meal_id = ? AND source = 'mcp' ORDER BY id").bind(mid).all();
    expect(edits.results.map((r: any) => r.action)).toEqual(["create", "update", "update", "update", "delete"]);
  });

  it("refuses image_url outside Discord's hosts", async () => {
    const r = await tool(token, "log_meal", { image_url: "https://evil.example/a.jpg" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatch(/discordapp/);
    const many = await tool(token, "log_meal", { image_base64: "AAAA", image_urls: Array(8).fill("https://cdn.discordapp.com/a.jpg") });
    expect(many.data.error).toMatch(/At most 8 photos/);
  });

  it("can't touch someone else's meal", async () => {
    expect((await tool(token, "get_meal", { id: "x" })).isError).toBe(true);
    expect((await tool(token, "update_meal", { id: "x", calories: 1 })).isError).toBe(true);
    expect((await tool(token, "delete_meal", { id: "x" })).isError).toBe(true);
    expect(await env.DB.prepare("SELECT calories FROM meals WHERE id = 'x'").first()).toEqual({ calories: 9999 });
  });

  it("manages My foods", async () => {
    const saved = (await tool(token, "save_my_food", { name: "Shokupan", unit: "1 slice", calories: 150, category: "grains" })).data;
    expect(saved).toMatchObject({ name: "Shokupan", food: "shokupan", calories: 150, protein_g: 0 });
    const replaced = (await tool(token, "save_my_food", { id: saved.id, name: "Shokupan", unit: "1 slice", calories: 160 })).data;
    expect(replaced).toMatchObject({ id: saved.id, calories: 160, category: "other" });
    expect((await tool(token, "list_my_foods")).data.foods.map((f: any) => f.calories)).toEqual([160]);
    expect((await tool(token, "save_my_food", { name: "x", unit: "1", category: "nope" })).isError).toBe(true);
    expect((await tool(token, "delete_my_food", { id: saved.id })).data).toEqual({ deleted: saved.id });
    expect((await tool(token, "list_my_foods")).data.foods).toEqual([]);
  });

  it("merges profile and goal changes", async () => {
    const r = (await tool(token, "update_settings", { profile: { weight_kg: 70 }, goals: { protein_g: { min: 120, max: null } } })).data;
    expect(r.profile).toMatchObject({ weight_kg: 70, age: null });
    expect(r.goals).toEqual({ calories: { min: 1800, max: 2200 }, protein_g: { min: 120, max: null } });
    const cleared = (await tool(token, "update_settings", { goals: { protein_g: { min: null, max: null } } })).data;
    expect(cleared.goals).toEqual({ calories: { min: 1800, max: 2200 } });
    expect(cleared.profile.weight_kg).toBe(70);
    expect((await tool(token, "update_settings", { profile: { age: 5 } })).isError).toBe(true);

    const s = (await tool(token, "suggest_goals", { profile: { weight_kg: 70, height_cm: 175, age: 35, sex: "male", training_hours_week: 5 } })).data;
    expect(s.goals.protein_g).toEqual({ min: 110, max: 140 });
  });

  it("shifts goals for single days, and judges those days against them", async () => {
    // Usual calories 1800-2200; Dec 1 ate 1500 (below), Dec 2 ate 2000 (within).
    const rest = (await tool(token, "set_day_goals", { date: "2026-12-01", goals: { calories: { shift: -400 } }, note: "rest day" })).data;
    expect(rest).toMatchObject({ date: "2026-12-01", changes: { calories: { shift: -400 } }, note: "rest day", goals: { calories: { min: 1400, max: 1800 } } });
    await tool(token, "set_day_goals", { date: "2026-12-02", goals: { calories: { min: 2500, max: 3000 }, carbs_g: { min: 400, max: null } } });
    // Merge: dropping carbs keeps calories.
    const merged = (await tool(token, "set_day_goals", { date: "2026-12-02", goals: { carbs_g: null } })).data;
    expect(merged.changes).toEqual({ calories: { min: 2500, max: 3000 } });

    const listed = (await tool(token, "list_day_goals", { from: "2026-12-01", to: "2026-12-31" })).data.days;
    expect(listed.map((d: any) => [d.date, d.goals.calories])).toEqual([["2026-12-01", { min: 1400, max: 1800 }], ["2026-12-02", { min: 2500, max: 3000 }]]);
    const days = (await tool(token, "daily_totals", { from: "2026-12-01", to: "2026-12-02" })).data.days;
    expect(days[0]).toMatchObject({ day_goals: { calories: { min: 1400, max: 1800 } }, day_note: "rest day" });

    const sum = (await tool(token, "period_summary", { from: "2026-12-01", to: "2026-12-07" })).data;
    expect(sum.nutrients.calories).toMatchObject({ goal: { min: 1800, max: 2200 }, below: 1, within: 1, above: 0, adjusted_days: 2 });

    expect((await tool(token, "set_day_goals", { date: "2026-02-30", goals: { calories: { shift: 100 } } })).isError).toBe(true);
    expect((await tool(token, "clear_day_goals", { date: "2026-12-01" })).data).toEqual({ date: "2026-12-01", cleared: true });
    expect((await tool(token, "set_day_goals", { date: "2026-12-02", goals: { calories: null } })).data).toMatchObject({ cleared: true });
    expect((await tool(token, "list_day_goals", { from: "2026-12-01", to: "2026-12-31" })).data.days).toEqual([]);
  });

  it("reports bad input as a tool error", async () => {
    const r = await tool(token, "daily_totals", { from: "2026-12-07", to: "2026-12-01" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatch(/on or before/);
  });

  it("refuses a consent approval posted from another origin", async () => {
    const res = await call("/oauth/authorize", {
      method: "POST",
      headers: { cookie: `__Host-session=${await session("me@example.com")}`, "content-type": "application/x-www-form-urlencoded", origin: "https://evil.fukada.us" },
      body: new URLSearchParams({ handle: "x", decision: "approve", write: "1" }),
    });
    expect(res.status).toBe(403);
  });

  it("cuts off a token once its email leaves ALLOWED_EMAILS", async () => {
    const saved = env.ALLOWED_EMAILS;
    env.ALLOWED_EMAILS = "other@example.com";
    try {
      const res = await call("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(403);
    } finally {
      env.ALLOWED_EMAILS = saved;
    }
  });
});
