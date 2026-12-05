export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ALLOWED_EMAILS?: string;
  DEV_USER_EMAIL?: string;
  /** Local testing: "1" returns a canned estimate instead of calling Claude. */
  MOCK_ESTIMATE?: string;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  calorie_goal: number | null;
  protein_goal_g: number | null;
  carbs_goal_g: number | null;
  fat_goal_g: number | null;
}
