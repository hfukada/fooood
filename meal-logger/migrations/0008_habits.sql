-- Each user's eating habits, in their own words (e.g. "I use very little dressing", "a spoonful of yogurt is 25 g").
-- Estimates get them in a per-user system prompt block (src/estimate.ts) so Claude corrects for them.
CREATE TABLE IF NOT EXISTS habits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_habits_user ON habits(user_id, created_at);
