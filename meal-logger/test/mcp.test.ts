// MCP server behind OAuth, end to end against local D1 and KV: register a client, sign in, consent, exchange the code, call tools.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { getPlatformProxy } from "wrangler";
import worker from "../src/index";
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

const session = (email: string) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "HS256" }).setIssuer("meal-logger").setIssuedAt().setExpirationTime("1h")
    .sign(new TextEncoder().encode(env.SESSION_SECRET!));
const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

/** Runs the whole flow for one user and returns an access token. */
async function connect(email: string): Promise<string> {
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

  const cookie = `session=${await session(email)}`;
  const page = await call(authorize, { headers: { cookie } });
  expect(page.status).toBe(200);
  const body = await page.text();
  expect(body).toContain("Test &#60;b&#62;agent&#60;/b&#62;"); // client-chosen name is escaped
  expect(body).toContain("client.test");
  const handle = body.match(/name="handle" value="([^"]+)"/)![1];

  const approve = await call("/oauth/authorize", {
    method: "POST",
    headers: { cookie: [cookie, ...cookiesOf(page)].join("; "), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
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

  it("lists read-only tools", async () => {
    const { tools } = await rpc(token, "tools/list");
    expect(tools.map((t: any) => t.name).sort()).toEqual(["daily_totals", "get_profile", "list_meals", "period_summary", "top_foods"]);
    expect(tools.every((t: any) => t.annotations.readOnlyHint)).toBe(true);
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

  it("reports bad input as a tool error", async () => {
    const r = await tool(token, "daily_totals", { from: "2026-12-07", to: "2026-12-01" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatch(/on or before/);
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
