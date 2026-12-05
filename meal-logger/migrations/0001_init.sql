-- Core schema shared by the web app and the Discord bot.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,          -- Google account email (lowercased)
  name TEXT,
  calorie_goal REAL,
  protein_goal_g REAL,
  carbs_goal_g REAL,
  fat_goal_g REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS meals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  eaten_at TEXT NOT NULL,              -- ISO 8601 UTC
  photo_key TEXT,                      -- R2 object key
  note TEXT,
  title TEXT,
  calories REAL,
  protein_g REAL,
  carbs_g REAL,
  fat_g REAL,
  fiber_g REAL,
  items_json TEXT,                     -- JSON array of {name, portion, calories, protein_g, carbs_g, fat_g}
  confidence TEXT,                     -- 'low' | 'medium' | 'high'
  source TEXT NOT NULL DEFAULT 'web',  -- 'web' | 'discord'
  model TEXT,                          -- model that produced the estimate, or 'manual'
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_meals_user_eaten ON meals(user_id, eaten_at);
