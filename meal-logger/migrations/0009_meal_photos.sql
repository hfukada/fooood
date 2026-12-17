-- Compressed meal photos for display, kept PHOTO_DAYS (src/photos.ts) and then deleted by the daily cron.
-- Separate from meals so meal queries never read the image bytes.
CREATE TABLE IF NOT EXISTS meal_photos (
  id TEXT PRIMARY KEY,
  meal_id TEXT NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,      -- order within one upload
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_meal_photos_meal ON meal_photos(meal_id, created_at, seq);
CREATE INDEX IF NOT EXISTS idx_meal_photos_created ON meal_photos(created_at);
