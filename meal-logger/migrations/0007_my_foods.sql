-- Each user's library of foods they eat often, with exact nutrition per unit (e.g. 1 slice of a 6-slice shokupan loaf).
-- Estimates are given the library; items that match get my_food_id and my_food_units in items_json, and the server
-- sets their nutrients to units x the per-unit values here (src/myfoods.ts applyMyFoods).
CREATE TABLE IF NOT EXISTS my_foods (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,                  -- display name, e.g. 'Arabiki sausage'
  aliases TEXT NOT NULL DEFAULT '',    -- comma-separated other names, e.g. 'arabiki, wiener'
  unit TEXT NOT NULL,                  -- what one unit is, e.g. '1 slice (6-slice loaf)', '1 link'
  food TEXT NOT NULL,                  -- generic food name for grouping, as in items_json
  category TEXT NOT NULL,              -- food_categories slug
  calories REAL NOT NULL,
  protein_g REAL NOT NULL,
  carbs_g REAL NOT NULL,
  fat_g REAL NOT NULL,
  fiber_g REAL NOT NULL,
  calcium_mg REAL NOT NULL,
  vitamin_k_mcg REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_my_foods_user_name ON my_foods(user_id, name COLLATE NOCASE);
