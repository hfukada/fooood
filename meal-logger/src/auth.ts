import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Env, User } from "./env";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Resolves the signed-in Google email.
 * In production, Cloudflare Access sits in front of the Worker and handles the
 * Google login; we verify its JWT so the Worker can't be reached around Access.
 * Locally (no ACCESS_TEAM_DOMAIN), DEV_USER_EMAIL stands in for the login.
 */
export async function getEmail(req: Request, env: Env): Promise<string | null> {
  if (!env.ACCESS_TEAM_DOMAIN) {
    return env.DEV_USER_EMAIL ? env.DEV_USER_EMAIL.toLowerCase() : null;
  }
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_AUD) return null;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  let jwks = jwksCache.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    jwksCache.set(issuer, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : null;
    return email;
  } catch {
    return null;
  }
}

export function isAllowed(email: string, env: Env): boolean {
  const list = (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.length === 0 || list.includes(email);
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
