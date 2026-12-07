import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import type { Env, User } from "./env";

// "Sign in with Google" (OpenID Connect, authorization code flow with PKCE), then our own signed session cookie.

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const googleJwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

const SESSION_COOKIE = "session";
const SESSION_DAYS = 30;
const LOGIN_COOKIE = "login"; // state, nonce and PKCE verifier between /auth/login and /auth/callback
const ISSUER = "meal-logger";

const cookieOpts = { httpOnly: true, secure: true, sameSite: "Lax" } as const;

type Ctx = Context<{ Bindings: Env }>;

/** Local development: no Google client configured and DEV_USER_EMAIL set. */
const devMode = (env: Env) => !env.GOOGLE_CLIENT_ID && !!env.DEV_USER_EMAIL;

function sessionKey(env: Env): Uint8Array {
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not set");
  return new TextEncoder().encode(env.SESSION_SECRET);
}

const sign = (env: Env, claims: Record<string, unknown>, expires: string) =>
  new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setIssuedAt().setExpirationTime(expires).sign(sessionKey(env));

async function verify(env: Env, token: string) {
  try {
    return (await jwtVerify(token, sessionKey(env), { issuer: ISSUER, algorithms: ["HS256"] })).payload;
  } catch (e) {
    console.warn("rejected signed cookie:", (e as Error).message);
    return null;
  }
}

/** The signed-in, allowed email for this request, or the HTTP status to answer with. */
export async function authenticate<E extends { Bindings: Env }>(c: Context<E>): Promise<{ email: string } | { status: 401 | 403 }> {
  if (devMode(c.env)) return { email: c.env.DEV_USER_EMAIL!.toLowerCase() };
  if (!c.env.GOOGLE_CLIENT_ID) {
    console.error("GOOGLE_CLIENT_ID is not set and DEV_USER_EMAIL is not set; nobody can sign in");
    return { status: 401 };
  }
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return { status: 401 };
  const claims = await verify(c.env, token);
  if (!claims || typeof claims.email !== "string") return { status: 401 };
  // Checked on every request, so removing an email from ALLOWED_EMAILS takes effect immediately.
  if (!isAllowed(claims.email, c.env)) return { status: 403 };
  return { email: claims.email };
}

/** Whether this email may use the app now: in ALLOWED_EMAILS, or the local dev user. Used for OAuth tokens (src/mcp.ts). */
export const mayUse = (email: string, env: Env) =>
  (devMode(env) && email.toLowerCase() === env.DEV_USER_EMAIL!.toLowerCase()) || isAllowed(email, env);

/** A same-origin path to return to after sign-in, else "/". */
export const safeNext = (next: unknown) =>
  typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";

/** An empty ALLOWED_EMAILS lets nobody in. */
export function isAllowed(email: string, env: Env): boolean {
  return (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.toLowerCase());
}

export async function getOrCreateUser(env: Env, email: string): Promise<User> {
  const existing = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<User>();
  if (existing) return existing;
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, name) VALUES (?, ?, ?)")
    .bind(id, email, email.split("@")[0])
    .run();
  return (await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<User>())!;
}

const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const redirectUri = (c: Ctx) => `${new URL(c.req.url).origin}/auth/callback`;

export const authRoutes = new Hono<{ Bindings: Env }>();

// ?next=/path returns there after sign-in (the OAuth consent page uses it).
authRoutes.get("/login", async (c) => {
  const next = safeNext(c.req.query("next"));
  if (devMode(c.env)) return c.redirect(next);
  if (!c.env.GOOGLE_CLIENT_ID) return c.text("Sign-in is not configured (GOOGLE_CLIENT_ID is not set).", 500);
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  setCookie(c, LOGIN_COOKIE, await sign(c.env, { state, nonce, verifier, next }, "10m"), { ...cookieOpts, path: "/auth", maxAge: 600 });
  const url = new URL(GOOGLE_AUTH);
  url.search = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(c),
    response_type: "code",
    scope: "openid email",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return c.redirect(url.toString());
});

authRoutes.get("/callback", async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) return c.text("Sign-in is not configured.", 500);
  const error = c.req.query("error");
  if (error) return c.text(`Google sign-in failed: ${error}`, 400);

  const loginToken = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: "/auth" });
  const login = loginToken ? await verify(c.env, loginToken) : null;
  const code = c.req.query("code");
  if (!login || !code || c.req.query("state") !== login.state) {
    return c.text("Sign-in expired or was started in another tab. Go back and try again.", 400);
  }

  const res = await fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID,
      client_secret: c.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(c),
      grant_type: "authorization_code",
      code_verifier: String(login.verifier),
    }),
  });
  if (!res.ok) {
    console.error("Google token exchange failed", res.status, await res.text());
    return c.text("Google sign-in failed while exchanging the code.", 502);
  }
  const { id_token } = await res.json<{ id_token?: string }>();
  if (!id_token) {
    console.error("Google token response had no id_token");
    return c.text("Google sign-in failed: no ID token.", 502);
  }

  let email: string;
  try {
    const { payload } = await jwtVerify(id_token, googleJwks, { issuer: GOOGLE_ISSUERS, audience: c.env.GOOGLE_CLIENT_ID });
    if (payload.nonce !== login.nonce) throw new Error("nonce mismatch");
    if (payload.email_verified !== true || typeof payload.email !== "string") throw new Error("email missing or not verified");
    email = payload.email.toLowerCase();
  } catch (e) {
    console.error("Google ID token rejected:", (e as Error).message);
    return c.text("Google sign-in failed: the ID token was not valid.", 401);
  }

  if (!isAllowed(email, c.env)) {
    console.warn("sign-in refused for", email);
    return c.text(`${email} is not allowed to use this app.`, 403);
  }
  setCookie(c, SESSION_COOKIE, await sign(c.env, { email }, `${SESSION_DAYS}d`), { ...cookieOpts, path: "/", maxAge: SESSION_DAYS * 86400 });
  return c.redirect(safeNext(login.next));
});

authRoutes.get("/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.html(`<!doctype html><meta name="viewport" content="width=device-width"><p>Signed out. <a href="/auth/login">Sign in again</a></p>`);
});
