// Sign-in checks against local D1. Google itself isn't called.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { getPlatformProxy } from "wrangler";
import { app } from "../src/index";
import type { Env } from "../src/env";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let prod: Env;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  prod = {
    ...proxy.env, DEV_USER_EMAIL: undefined, GOOGLE_CLIENT_ID: "client-id", GOOGLE_CLIENT_SECRET: "client-secret",
    SESSION_SECRET: "test-secret-test-secret-test-secret", ALLOWED_EMAILS: "me@example.com, Partner@example.com",
  };
});
afterAll(async () => proxy?.dispose());

const session = (email: string, secret = prod.SESSION_SECRET!) =>
  new SignJWT({ email }).setProtectedHeader({ alg: "HS256" }).setIssuer("meal-logger").setIssuedAt().setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
const me = (env: Env, cookie?: string) => app.request("https://app.test/api/me", { headers: cookie ? { cookie } : {} }, env);

describe("session", () => {
  it("uses DEV_USER_EMAIL when no Google client is configured", async () => {
    const res = await me({ ...prod, GOOGLE_CLIENT_ID: undefined, DEV_USER_EMAIL: "Dev@Example.com" });
    expect(res.status).toBe(200);
    expect((await res.json<{ email: string }>()).email).toBe("dev@example.com");
  });

  it("requires a valid session cookie for an allowed email", async () => {
    expect((await me(prod)).status).toBe(401);
    expect((await me(prod, `session=${await session("me@example.com")}`)).status).toBe(200);
    expect((await me(prod, `session=${await session("partner@example.com")}`)).status).toBe(200);
    expect((await me(prod, `session=${await session("stranger@example.com")}`)).status).toBe(403);
    expect((await me(prod, `session=${await session("me@example.com", "some-other-secret-some-other-secret")}`)).status).toBe(401);
    expect((await me({ ...prod, ALLOWED_EMAILS: "" }, `session=${await session("me@example.com")}`)).status).toBe(403);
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
    expect(res.headers.get("set-cookie")).toMatch(/^login=.*HttpOnly.*Secure/i);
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
});
