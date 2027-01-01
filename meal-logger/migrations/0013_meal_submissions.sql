-- One row per "Log meal" submission (src/submissions.ts), keyed by a random id the browser makes per form, so a retry after
-- a dropped connection returns the meal already logged instead of logging it twice. meal_id is NULL while estimating.
-- The daily cron deletes rows older than a day.
CREATE TABLE meal_submissions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  meal_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX meal_submissions_created ON meal_submissions (created_at);
