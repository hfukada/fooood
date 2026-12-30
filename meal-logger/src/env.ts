import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** OAuth clients, grants and tokens for the MCP server (src/oauth.ts). */
  OAUTH_KV: KVNamespace;
  /** Set by OAuthProvider on every request. */
  OAUTH_PROVIDER: OAuthHelpers;
  /** Public origin, e.g. https://fooood.oog.fukada.us. The MCP resource URL is PUBLIC_URL/mcp. */
  PUBLIC_URL?: string;
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
  /** IANA zone for the Discord bot's "today" and meal times. */
  TIMEZONE?: string;
  /** Google OAuth client for sign-in. Unset locally to use DEV_USER_EMAIL instead. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Signs session cookies. Any long random string. */
  SESSION_SECRET?: string;
  /** Encrypts stored Garmin API keys (src/garmin.ts). Any long random string; changing it means relinking Garmin. */
  GARMIN_KEY_SECRET?: string;
  /** Comma-separated Google emails allowed in. Empty lets nobody in. A secret (.env.prod), so the list stays out of git. */
  ALLOWED_EMAILS?: string;
  DEV_USER_EMAIL?: string;
  /** Local testing: "1" returns a canned estimate instead of calling Claude. */
  MOCK_ESTIMATE?: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;
  /** "discordId:email,discordId:email" */
  DISCORD_USER_MAP: string;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  /** JSON Profile (src/goals.ts), or null if never set. */
  profile_json: string | null;
  /** JSON Goals (src/goals.ts), or null if never set. */
  goals_json: string | null;
}

export const model = (env: Env) => env.CLAUDE_MODEL || "claude-opus-5-6";
/** TIMEZONE from the environment, else the machine's local zone (UTC on Cloudflare's servers). */
export const tz = (env: Env) => env.TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
