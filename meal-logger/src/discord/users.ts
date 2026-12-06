import type { Env, User } from "../env";
import { getOrCreateUser } from "../auth";

/** Parse DISCORD_USER_MAP into discordId -> lowercased email. */
export function parseUserMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of (raw || "").split(",")) {
    const [id, email] = pair.split(":").map((s) => s?.trim());
    if (id && email) map.set(id, email.toLowerCase());
  }
  return map;
}

/**
 * Find the app user for a Discord account, creating the row if they have not
 * signed in to the web app yet (the web app finds it later by email).
 */
export async function resolveUser(env: Env, discordId: string): Promise<User | null> {
  const email = parseUserMap(env.DISCORD_USER_MAP).get(discordId);
  return email ? getOrCreateUser(env, email) : null;
}
