// Optional Garmin Connect link through Garmin's Personal API (a key the user creates at
// https://connect.garmin.com/app/settings/personalApiToken). We read only each day's summary: total, active and resting kcal
// and steps. The key is stored encrypted (AES-256-GCM under GARMIN_KEY_SECRET, bound to its user id) and never sent back
// to the browser.
import type { Env } from "./env";
import { InputError } from "./goals";
import { localDate } from "./time";

const BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const DAILY_PATH = "/usersummary-service/usersummary/daily";
const USER_AGENT = "fooood/1.0";

/** History fetched on linking and averaged for goals and automatic shifts, and the fewest worn days that count as enough. */
export const WINDOW_DAYS = 14;
export const MIN_DAYS = 7;
/** A day with fewer steps than this is treated as the watch not being worn (Garmin then reports resting kcal only). */
const MIN_STEPS = 1000;
/** Most day requests in one sync, to stay well under the Workers subrequest limit. */
const MAX_REQUESTS = 20;
/** A day fetched this many days after it (or later) is final and never fetched again; the watch may upload late. */
const FINAL_AFTER_DAYS = 2;
/** Pause between requests; Garmin publishes no limit, so stay gentle. */
const PACE_MS = 250;
/** Waits before retrying a 5xx or network failure. Garmin's gateway answers 504 at busy times (the top of the hour). */
const RETRY_MS = [1000, 4000];

export class GarminError extends Error {}

// ---------- Key storage ----------
// Its own secret, so rotating SESSION_SECRET (sign-in) doesn't break stored keys, and vice versa.
async function cryptoKey(env: Env): Promise<CryptoKey> {
  if (!env.GARMIN_KEY_SECRET) throw new Error("GARMIN_KEY_SECRET is not set");
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.GARMIN_KEY_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("garmin-api-key") },
    raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// The user id is authenticated data: a ciphertext copied onto another user's row fails to decrypt instead of syncing
// someone else's Garmin data into that account.
const aad = (userId: string) => new TextEncoder().encode(`garmin-api-key:${userId}`);

export async function encryptKey(env: Env, userId: string, apiKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(userId) }, await cryptoKey(env), new TextEncoder().encode(apiKey)));
  return `${b64(iv)}.${b64(ct)}`;
}
/** Throws GarminError when the stored key can't be decrypted (another user's row, or a changed GARMIN_KEY_SECRET). */
export async function decryptKey(env: Env, userId: string, stored: string): Promise<string> {
  const [iv, ct] = stored.split(".");
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: aad(userId) }, await cryptoKey(env), unb64(ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new GarminError("The stored Garmin key can't be read: unlink and link again");
  }
}

// ---------- Garmin requests ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch, retried after RETRY_MS on a network error or 5xx. Returns the last response (or rethrows) once out of retries. */
async function fetchRetry(f: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const res = await f(url, init);
      if (res.status < 500 || i >= RETRY_MS.length) return res;
    } catch (e) {
      if (i >= RETRY_MS.length) throw e;
    }
    await sleep(RETRY_MS[i]);
  }
}

/** Exchanges the API key for a short-lived bearer token. Error messages name the status, never the key. */
export async function garminToken(apiKey: string, f: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchRetry(f, BASE_URL + TOKEN_PATH, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${apiKey}`, "User-Agent": USER_AGENT } });
  } catch {
    throw new GarminError("Couldn't reach Garmin");
  }
  if (res.status === 401 || res.status === 403) throw new GarminError("Garmin didn't accept that key");
  if (!res.ok) throw new GarminError(`Garmin answered ${res.status}`);
  return (await res.text()).trim();
}

export interface GarminDay { date: string; total_kcal: number | null; active_kcal: number | null; bmr_kcal: number | null; steps: number | null }

const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : null);

export async function fetchDay(token: string, date: string, f: typeof fetch = fetch): Promise<GarminDay> {
  let res: Response;
  try {
    res = await fetchRetry(f, `${BASE_URL}${DAILY_PATH}?calendarDate=${date}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT } });
  } catch {
    throw new GarminError("Couldn't reach Garmin");
  }
  if (!res.ok) throw new GarminError(`Garmin daily summary answered ${res.status}`);
  const j = (await res.json()) as Record<string, unknown>;
  return { date, total_kcal: num(j.totalKilocalories), active_kcal: num(j.activeKilocalories), bmr_kcal: num(j.bmrKilocalories), steps: num(j.totalSteps) };
}

// ---------- Dates ----------
export const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);

// ---------- Account and sync ----------
export interface GarminStatus {
  connected: boolean;
  connected_at?: string;
  last_sync_at?: string | null;
  last_error?: string | null;
  /** Averages over worn days in the last WINDOW_DAYS complete days, or null with fewer than MIN_DAYS of them. */
  activity: Activity | null;
}
export interface Activity { active_kcal: number; total_kcal: number; days: number; from: string; to: string }

interface AccountRow { user_id: string; key_enc: string; connected_at: string; last_sync_at: string | null; last_error: string | null }

const worn = (d: GarminDay) => d.steps != null && d.steps >= MIN_STEPS && (d.active_kcal ?? 0) > 0;

/** Average burn over worn days among the WINDOW_DAYS complete days before `today`. */
export async function activity(env: Env, userId: string, today: string): Promise<Activity | null> {
  const from = addDays(today, -WINDOW_DAYS), to = addDays(today, -1);
  const { results } = await env.DB.prepare(
    "SELECT date, total_kcal, active_kcal, bmr_kcal, steps FROM garmin_days WHERE user_id = ? AND date >= ? AND date <= ?",
  ).bind(userId, from, to).all<GarminDay>();
  const days = results.filter(worn);
  if (days.length < MIN_DAYS) return null;
  const avg = (k: "active_kcal" | "total_kcal") => Math.round(days.reduce((s, d) => s + (d[k] ?? 0), 0) / days.length);
  return { active_kcal: avg("active_kcal"), total_kcal: avg("total_kcal"), days: days.length, from, to };
}

export async function garminStatus(env: Env, userId: string, timeZone: string): Promise<GarminStatus> {
  const a = await env.DB.prepare("SELECT * FROM garmin_accounts WHERE user_id = ?").bind(userId).first<AccountRow>();
  if (!a) return { connected: false, activity: null };
  return {
    connected: true, connected_at: a.connected_at, last_sync_at: a.last_sync_at, last_error: a.last_error,
    activity: await activity(env, userId, localDate(new Date(), timeZone)),
  };
}

/** Stored burn per date in a range, for agents comparing intake with burn. */
export async function garminDays(env: Env, userId: string, from: string, to: string): Promise<Map<string, GarminDay & { worn: boolean }>> {
  const { results } = await env.DB.prepare(
    "SELECT date, total_kcal, active_kcal, bmr_kcal, steps FROM garmin_days WHERE user_id = ? AND date >= ? AND date <= ?",
  ).bind(userId, from, to).all<GarminDay>();
  return new Map(results.map((d) => [d.date, { ...d, worn: worn(d) }]));
}

/**
 * Fetches the days in the window that aren't final: never fetched, or last fetched before FINAL_AFTER_DAYS had passed
 * (today and yesterday, mostly). Final days are never fetched again. At most MAX_REQUESTS, newest first.
 * Records the outcome on the account. Returns how many days were fetched.
 */
export async function syncUser(env: Env, userId: string, timeZone: string, f: typeof fetch = fetch): Promise<number> {
  const a = await env.DB.prepare("SELECT * FROM garmin_accounts WHERE user_id = ?").bind(userId).first<AccountRow>();
  if (!a) throw new InputError("Garmin isn't connected");
  const today = localDate(new Date(), timeZone), from = addDays(today, -WINDOW_DAYS);
  const { results } = await env.DB.prepare("SELECT date, synced_at FROM garmin_days WHERE user_id = ? AND date >= ?").bind(userId, from).all<{ date: string; synced_at: string }>();
  const final = new Set(results.filter((r) => localDate(new Date(r.synced_at), timeZone) >= addDays(r.date, FINAL_AFTER_DAYS)).map((r) => r.date));
  const want: string[] = [];
  for (let d = today; d >= from; d = addDays(d, -1)) if (!final.has(d)) want.push(d);
  const dates = want.slice(0, MAX_REQUESTS);
  let fetched = 0;
  try {
    const token = await garminToken(await decryptKey(env, userId, a.key_enc), f);
    for (const date of dates) {
      if (fetched) await sleep(PACE_MS);
      const d = await fetchDay(token, date, f);
      await env.DB.prepare(
        `INSERT INTO garmin_days (user_id, date, total_kcal, active_kcal, bmr_kcal, steps) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, date) DO UPDATE SET total_kcal = excluded.total_kcal, active_kcal = excluded.active_kcal,
           bmr_kcal = excluded.bmr_kcal, steps = excluded.steps, synced_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).bind(userId, d.date, d.total_kcal, d.active_kcal, d.bmr_kcal, d.steps).run();
      fetched++;
    }
    await env.DB.prepare("UPDATE garmin_accounts SET last_sync_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_error = NULL WHERE user_id = ?").bind(userId).run();
  } catch (e) {
    const msg = e instanceof GarminError ? e.message : "Sync failed";
    await env.DB.prepare("UPDATE garmin_accounts SET last_error = ? WHERE user_id = ?").bind(msg, userId).run();
    if (e instanceof GarminError) throw new InputError(msg);
    throw e;
  }
  return fetched;
}

/** Checks the key with Garmin, stores it encrypted, and pulls today and the WINDOW_DAYS days before. */
export async function connectGarmin(env: Env, userId: string, apiKey: unknown, timeZone: string, f: typeof fetch = fetch): Promise<number> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key || key.length > 4000 || /\s/.test(key)) throw new InputError("Paste the Garmin personal API key");
  try {
    await garminToken(key, f);
  } catch (e) {
    if (e instanceof GarminError) throw new InputError(e.message);
    throw e;
  }
  await env.DB.prepare(
    `INSERT INTO garmin_accounts (user_id, key_enc) VALUES (?, ?)
     ON CONFLICT (user_id) DO UPDATE SET key_enc = excluded.key_enc, connected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_error = NULL`,
  ).bind(userId, await encryptKey(env, userId, key)).run();
  return syncUser(env, userId, timeZone, f);
}

/** Forgets the key and every stored day. */
export async function disconnectGarmin(env: Env, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM garmin_accounts WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM garmin_days WHERE user_id = ?").bind(userId),
  ]);
}

/** Cron (every 3 hours): sync every linked account; one account's failure doesn't stop the rest. */
export async function syncAll(env: Env, timeZone: string): Promise<{ synced: number; failed: number }> {
  const { results } = await env.DB.prepare("SELECT user_id FROM garmin_accounts").all<{ user_id: string }>();
  let synced = 0, failed = 0;
  for (const { user_id } of results) {
    try { await syncUser(env, user_id, timeZone); synced++; } catch (e) { failed++; console.error(`garmin sync ${user_id}:`, e instanceof Error ? e.message : e); }
  }
  return { synced, failed };
}
