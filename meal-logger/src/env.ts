export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
  /** IANA zone for the Discord bot's "today" and meal times. */
  TIMEZONE?: string;
  /** Google OAuth client for sign-in. Unset locally to use DEV_USER_EMAIL instead. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Signs session cookies. Any long random string. */
  SESSION_SECRET?: string;
  /** Comma-separated Google emails allowed in. Empty lets nobody in. */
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
  calorie_goal: number | null;
  protein_goal_g: number | null;
  carbs_goal_g: number | null;
  fat_goal_g: number | null;
  fiber_goal_g: number | null;
  calcium_goal_mg: number | null;
  vitamin_k_goal_mcg: number | null;
}

export const model = (env: Env) => env.CLAUDE_MODEL || "claude-opus-5-5";
/** TIMEZONE from the environment, else the machine's local zone (UTC on Cloudflare's servers). */
export const tz = (env: Env) => env.TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
