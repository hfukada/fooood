export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;
  ANTHROPIC_API_KEY: string;
  /** "discordId:email,discordId:email" */
  DISCORD_USER_MAP: string;
  TIMEZONE?: string;
  CLAUDE_MODEL?: string;
}

export const model = (env: Env) => env.CLAUDE_MODEL || "claude-opus-5-5";
export const tz = (env: Env) => env.TIMEZONE || "Asia/Tokyo";
