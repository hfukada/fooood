-- One-day changes to the goal ranges, e.g. more calories and carbs on a long-run day. Set through the MCP server or the API only.
-- date: local YYYY-MM-DD. goals_json, per nutrient, either {"shift": 600} (added to both ends of the user's range) or
-- {"min": 3000, "max": 3300} (replaces the range that day). Nutrients left out keep the user's range.
CREATE TABLE IF NOT EXISTS day_goals (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  goals_json TEXT NOT NULL,
  note TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, date)
);
