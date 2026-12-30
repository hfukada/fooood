// Sign-in checks against local D1. Google itself isn't called.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import { createSession, crossOrigin, purgeExpiredSessions } from "../src/auth";
import type { Env } from "../src/env";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let prod: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  prod = {
    ...proxy.env, DEV_USER_EMAIL: undefined, GOOGLE_CLIENT_ID: "client-id", GOOGLE_CLIENT_SECRET: "client-secret",
    SESSION_SECRET: "test-secret-test-secret-test-secret", ALLOWED_EMAILS: "me@example.com, Partner@example.com",
  };
  await prod.DB.exec("DELETE FROM sessions;");
});
afterAll(async () => proxy?.dispose());

const cookie = (token: string) => `__Host-session=${token}`;
const me = (env: Env, cookieHeader?: string, init: RequestInit = {}) =>
  app.request("https://app.test/api/me", { ...init, headers: { ...(cookieHeader && { cookie: cookieHeader }), ...init.headers } }, env);
/** A token signed with SESSION_SECRET, as the old cookie sessions were: no longer accepted. */
const signed = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuer("meal-logger").setIssuedAt().setExpirationTime("1h")
    .sign(new TextEncoder().encode(prod.SESSION_SECRET!));

describe("session", () => {
  it("uses DEV_USER_EMAIL when no Google client is configured", async () => {
    const res = await me({ ...prod, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "Dev@Example.com" });
    expect(res.status).toBe(200);
    expect((await res.json<{ email: string }>()).email).toBe("dev@example.com");
  });

  it("requires a live session for an allowed email", async () => {
    expect((await me(prod)).status).toBe(401);
    expect((await me(prod, cookie(await createSession(prod, "me@example.com")))).status).toBe(200);
    expect((await me(prod, cookie(await createSession(prod, "partner@example.com")))).status).toBe(200);
    expect((await me(prod, cookie(await createSession(prod, "stranger@example.com")))).status).toBe(403);
    expect((await me(prod, cookie("made-up-token"))).status).toBe(401);
    expect((await me({ ...prod, ALLOWED_EMAILS: "" }, cookie(await createSession(prod, "me@example.com")))).status).toBe(403);
  });

  it("doesn't accept signed tokens, or the old cookie name", async () => {
    expect((await me(prod, cookie(await signed({ email: "me@example.com" })))).status).toBe(401);
    expect((await me(prod, cookie(await signed({ email: "me@example.com", typ: "login", state: "s", nonce: "n", verifier: "v" })))).status).toBe(401);
    expect((await me(prod, `session=${await createSession(prod, "me@example.com")}`)).status).toBe(401);
  });

  it("signing out ends the session on the server", async () => {
    const token = await createSession(prod, "me@example.com");
    expect((await me(prod, cookie(token))).status).toBe(200);
    const out = await app.request("https://app.test/auth/logout", { headers: { cookie: cookie(token) } }, prod);
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-session=;/);
    expect((await me(prod, cookie(token))).status).toBe(401); // a copied cookie is dead too
  });

  it("expired sessions are refused and purged", async () => {
    const token = await createSession(prod, "me@example.com");
    await prod.DB.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE email = 'me@example.com'").run();
    expect((await me(prod, cookie(token))).status).toBe(401);
    expect(await purgeExpiredSessions(prod)).toBeGreaterThan(0);
    expect((await prod.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE expires_at <= ?").bind(new Date().toISOString()).first<{ n: number }>())!.n).toBe(0);
  });

  it("extends a session in use once a day has passed", async () => {
    await prod.DB.exec("DELETE FROM sessions WHERE email = 'partner@example.com';");
    const token = await createSession(prod, "partner@example.com");
    expect((await me(prod, cookie(token))).headers.get("set-cookie")).toBeNull(); // fresh: no write
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString();
    await prod.DB.prepare("UPDATE sessions SET expires_at = ? WHERE email = 'partner@example.com'").bind(soon).run();
    const res = await me(prod, cookie(token));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^__Host-session=.*Max-Age=2592000.*Secure/i);
    const row = await prod.DB.prepare("SELECT expires_at FROM sessions WHERE email = 'partner@example.com'").first<{ expires_at: string }>();
    expect(Date.parse(row!.expires_at)).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });
});

describe("cross-origin writes", () => {
  const req = (method: string, headers: Record<string, string>) => new Request("https://app.test/api/meals/x", { method, headers });

  it("tells a write from another origin or subdomain apart from one from this page", () => {
    expect(crossOrigin(req("DELETE", { origin: "https://app.test" }))).toBe(false);
    expect(crossOrigin(req("DELETE", { origin: "https://evil.fukada.us" }))).toBe(true);
    expect(crossOrigin(req("POST", { origin: "null" }))).toBe(true);
    expect(crossOrigin(req("POST", { "sec-fetch-site": "same-site" }))).toBe(true);
    expect(crossOrigin(req("POST", { "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(crossOrigin(req("POST", {}))).toBe(false); // not from a browser page (scripts, tests)
    expect(crossOrigin(req("GET", { origin: "https://evil.fukada.us" }))).toBe(false); // reads change nothing
  });

  it("refuses a signed-in write from another origin", async () => {
    const token = await createSession(prod, "me@example.com");
    const res = await app.request("https://app.test/api/habits", {
      method: "POST", body: JSON.stringify({ text: "planted" }),
      headers: { cookie: cookie(token), origin: "https://evil.fukada.us", "content-type": "text/plain" },
    }, prod);
    expect(res.status).toBe(403);
  });
});

describe("errors", () => {
  it("hides internal error details", async () => {
    const broken = { ...prod, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "dev@example.com",
      DB: { prepare: () => { throw new Error("D1_ERROR: no such table: secret_internal"); } } as unknown as D1Database };
    const res = await me(broken);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Server error" });
  });
});

describe("google flow", () => {
  it("redirects to Google with PKCE and sets the login cookie", async () => {
    const res = await app.request("https://app.test/auth/login", {}, prod);
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/auth/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(res.headers.get("set-cookie")).toMatch(/^__Host-login=.*Path=\/.*HttpOnly.*Secure/i);
  });

  it("returns to a same-origin next path after sign-in, never another site", async () => {
    const dev = { ...prod, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "dev@example.com" };
    const login = async (next: string) => (await app.request(`https://app.test/auth/login?next=${encodeURIComponent(next)}`, {}, dev)).headers.get("location");
    expect(await login("/oauth/authorize?client_id=x")).toBe("/oauth/authorize?client_id=x");
    expect(await login("//evil.test/")).toBe("/");
    expect(await login("https://evil.test/")).toBe("/");
  });

  it("rejects a callback without a matching login cookie", async () => {
    const res = await app.request("https://app.test/auth/callback?code=abc&state=forged", {}, prod);
    expect(res.status).toBe(400);
  });

  it("rejects a login cookie without typ: login, even with matching state", async () => {
    const forged = await signed({ state: "s", nonce: "n", verifier: "v" });
    const res = await app.request("https://app.test/auth/callback?code=abc&state=s", { headers: { cookie: `__Host-login=${forged}` } }, prod);
    expect(res.status).toBe(400);
  });
});
