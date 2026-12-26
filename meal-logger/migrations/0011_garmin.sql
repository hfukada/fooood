-- Optional Garmin Connect link (src/garmin.ts): a Garmin personal API key per user, encrypted with a key derived from
-- SESSION_SECRET, and each day's energy burn from Garmin's daily summary. With enough days, goal suggestions use the
-- measured burn instead of the training/everyday hours in the profile.
CREATE TABLE IF NOT EXISTS garmin_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_enc TEXT NOT NULL,
  connected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_sync_at TEXT,
  last_error TEXT
);

-- date: local YYYY-MM-DD (Garmin's calendar date). steps is null when the watch recorded none (not worn).
CREATE TABLE IF NOT EXISTS garmin_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  total_kcal REAL,
  active_kcal REAL,
  bmr_kcal REAL,
  steps INTEGER,
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, date)
);
