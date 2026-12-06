-- Discord chat history and the audit trail of meal changes.

-- Recent /ask conversation per Discord user (plain text turns only).
CREATE TABLE IF NOT EXISTS discord_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS discord_chat_user ON discord_chat(user_id, id);

-- Audit trail of every meal change (web and Discord), so edits can be reviewed or undone.
CREATE TABLE IF NOT EXISTS meal_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meal_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,            -- create | update | delete
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  source TEXT NOT NULL,            -- web | discord
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
