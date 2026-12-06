// Chat history for /ask. Plain text only; trimmed to the most recent turns.
import type { Env } from "../env";

const HISTORY_TURNS = 20;

export async function loadChat(env: Env, userId: string): Promise<{ role: "user" | "assistant"; content: string }[]> {
  const r = await env.DB.prepare("SELECT role, content FROM discord_chat WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .bind(userId, HISTORY_TURNS).all<{ role: "user" | "assistant"; content: string }>();
  const rows = r.results.reverse();
  while (rows.length && rows[0].role !== "user") rows.shift(); // must start with a user turn
  return rows;
}

export async function appendChat(env: Env, userId: string, user: string, assistant: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO discord_chat (user_id, role, content) VALUES (?, 'user', ?)").bind(userId, user),
    env.DB.prepare("INSERT INTO discord_chat (user_id, role, content) VALUES (?, 'assistant', ?)").bind(userId, assistant),
    env.DB.prepare("DELETE FROM discord_chat WHERE user_id = ? AND id NOT IN (SELECT id FROM discord_chat WHERE user_id = ? ORDER BY id DESC LIMIT 200)").bind(userId, userId),
  ]);
}

export async function clearChat(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM discord_chat WHERE user_id = ?").bind(userId).run();
}
