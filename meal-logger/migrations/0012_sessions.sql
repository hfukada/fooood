-- Web sessions (src/auth.ts). The cookie holds a random token; only its SHA-256 is stored, so reading this table
-- doesn't let anyone sign in. Sign-out deletes the row; the daily cron deletes expired ones.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,           -- hex SHA-256 of the cookie token
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_email ON sessions (email);
CREATE INDEX sessions_expires ON sessions (expires_at);
