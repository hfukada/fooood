-- Copy of the web app's migrations/0001_init.sql layout (as described by that thread), so the bot can be tested on its own.
-- Delete this file when deploying alongside the web app; its own 0001 creates these.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  calorie_goal REAL,
  protein_goal_g REAL,
  carbs_goal_g REAL,
  fat_goal_g REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS meals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  eaten_at TEXT NOT NULL,          -- ISO 8601, UTC
  photo_key TEXT,                  -- R2 object key
  note TEXT,                       -- the user's optional text
  title TEXT NOT NULL,
  calories REAL NOT NULL,
  protein_g REAL NOT NULL,
  carbs_g REAL NOT NULL,
  fat_g REAL NOT NULL,
  fiber_g REAL,
  items_json TEXT NOT NULL DEFAULT '[]',
  confidence TEXT,                 -- low | medium | high
  source TEXT NOT NULL DEFAULT 'web',  -- web | discord
  model TEXT,                      -- model id, or 'manual' after hand edits
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS meals_user_time ON meals(user_id, eaten_at);
