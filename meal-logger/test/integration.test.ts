// Runs the handler against local D1 (wrangler's platform proxy). No Discord or Claude calls.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import { handleDiscord, logMeal } from "../src/discord/handler";
import { chat, runTool } from "../src/discord/chat";
import { appendChat, loadChat } from "../src/discord/history";
import { resolveUser } from "../src/discord/users";
import type { Env } from "../src/env";
import type { EstimateResult } from "../src/estimate";
import { getMeal, insertMeal } from "../src/meals";
import { claudeReply, keypair, sign } from "./helpers";

let proxy: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let env: Env;
let priv: CryptoKey;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

beforeAll(async () => {
  proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc" });
  const kp = await keypair();
  priv = kp.priv;
  env = { ...proxy.env, DISCORD_PUBLIC_KEY: kp.pubHex, DISCORD_APPLICATION_ID: "app", ANTHROPIC_API_KEY: "unused",
    DISCORD_USER_MAP: "111:me@example.com,222:wife@example.com", TIMEZONE: "America/Los_Angeles" };
  await env.DB.exec("DELETE FROM meals; DELETE FROM meal_edits; DELETE FROM discord_chat; DELETE FROM users;");
});
afterAll(async () => proxy?.dispose());

async function call(payload: unknown, opts: { badSig?: boolean } = {}) {
  const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000));
  const sig = await sign(priv, ts + body + (opts.badSig ? "x" : ""));
  const res = await handleDiscord(new Request("https://x/discord/interactions", {
    method: "POST", body, headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
  }), env, ctx);
  return { status: res.status, body: res.status === 200 ? await res.json<any>() : await res.text() };
}
const cmd = (userId: string, name: string, options: unknown[] = [], extra = {}) =>
  ({ id: "1", type: 2, token: "t", application_id: "app", member: { user: { id: userId, username: "u" } }, data: { name, type: 1, options, ...extra } });

describe("interactions", () => {
  it("rejects bad signatures and answers pings", async () => {
    expect((await call({ type: 1 }, { badSig: true })).status).toBe(401);
    expect((await call({ type: 1 })).body).toEqual({ type: 1 });
  });

  it("refuses unlinked users and shows their id", async () => {
    const r = await call(cmd("999", "today"));
    expect(r.body.data.content).toContain("`999`");
    expect(r.body.data.flags).toBe(64);
  });

  it("creates the user row on first use and shows an empty day", async () => {
    const r = await call(cmd("111", "today"));
    expect(r.body.data.content).toContain("Nothing logged for today");
    expect(await env.DB.prepare("SELECT email FROM users").all()).toMatchObject({ results: [{ email: "me@example.com" }] });
  });

  it("validates /log input before deferring", async () => {
    expect((await call(cmd("111", "log"))).body.data.content).toContain("Add a photo");
    const notPhoto = cmd("111", "log", [{ name: "photo", type: 11, value: "a1" }], {
      resolved: { attachments: { a1: { id: "a1", filename: "doc.pdf", content_type: "application/pdf", size: 1, url: "u", proxy_url: "p" } } },
    });
    expect((await call(notPhoto)).body.data.content).toContain("doesn't look like a photo");
    expect((await call(cmd("111", "log", [{ name: "note", type: 3, value: "2 eggs" }]))).body).toEqual({ type: 5 });
  });

  it("clears chat with /forget", async () => {
    const u = (await resolveUser(env, "111"))!;
    await appendChat(env, u.id, "hi", "hello");
    expect((await loadChat(env, u.id)).length).toBe(2);
    await call(cmd("111", "forget"));
    expect((await loadChat(env, u.id)).length).toBe(0);
  });
});

describe("/log", () => {
  it("shows per-item macros and leaves the meal id in /ask history", async () => {
    const u = (await resolveUser({ ...env, MOCK_ESTIMATE: "1" }, "111"))!;
    await env.DB.prepare("DELETE FROM discord_chat WHERE user_id = ?").bind(u.id).run();
    const text = await logMeal({ ...env, MOCK_ESTIMATE: "1" }, u.id, [], "chicken and rice");
    expect(text).toMatch(/• Grilled chicken breast \(.+\): \d+ kcal · P \d+g · C \d+g · F \d+g/);
    const hist = await loadChat(env, u.id);
    expect(hist.map((h) => h.role)).toEqual(["user", "assistant"]);
    expect(hist[0].content).toBe("/log chicken and rice");
    const id = hist[1].content.match(/\[meal_id: (.+)\]/)?.[1];
    expect(text).not.toContain("meal_id");
    expect((await getMeal(env, u.id, id!))?.note).toBe("chicken and rice");
  });
});

describe("chat tools", () => {
  it("lists, edits and deletes only the caller's meals", async () => {
    const me = (await resolveUser(env, "111"))!;
    const wife = (await resolveUser(env, "222"))!;
    const est = (title: string, calories: number, protein_g: number, carbs_g: number, fat_g: number): EstimateResult =>
      ({ title, calories, protein_g, carbs_g, fat_g, fiber_g: 5, calcium_mg: 100, vitamin_k_mcg: 10, items: [], confidence: "medium", notes: "", eaten_at_local: "", model: "test" });
    const at = { eatenAt: "2026-12-04T20:00:00.000Z", note: null, source: "discord" as const };
    await insertMeal(env, { ...at, id: "m1", userId: me.id }, est("Burrito", 900, 40, 100, 35), "t");
    await insertMeal(env, { ...at, id: "m2", userId: wife.id }, est("Salad", 400, 20, 30, 20), "t");

    const list: any = await runTool(env, me.id, "list_meals", { from_date: "2026-12-04", to_date: "2026-12-04" });
    expect(list.meals.map((m: any) => m.id)).toEqual(["m1"]);
    expect(list.totals.calories).toBe(900);

    await expect(runTool(env, me.id, "get_meal", { meal_id: "m2" })).rejects.toThrow("No meal");
    await expect(runTool(env, me.id, "update_meal", { meal_id: "m2", reason: "x", calories: 1 })).rejects.toThrow("No meal");
    await expect(runTool(env, me.id, "update_meal", { meal_id: "m1", reason: "x", calories: -5 })).rejects.toThrow("Bad value");

    const upd: any = await runTool(env, me.id, "update_meal", { meal_id: "m1", reason: "small size", calories: 600, eaten_at_local: "2026-12-04T13:15" });
    expect(upd.calories).toBe(600);
    const row = (await getMeal(env, me.id, "m1"))!;
    expect(row.eaten_at).toBe("2026-12-04T21:15:00.000Z");
    expect(row.model).toBe("manual");
    const edits = await env.DB.prepare("SELECT action, reason FROM meal_edits WHERE meal_id = 'm1' ORDER BY id").all();
    expect(edits.results).toEqual([{ action: "create", reason: "t" }, { action: "update", reason: "small size" }]);

    await expect(runTool(env, me.id, "delete_meal", { meal_id: "m2", reason: "x" })).rejects.toThrow("No meal");
    await runTool(env, me.id, "delete_meal", { meal_id: "m1", reason: "asked" });
    expect(await getMeal(env, me.id, "m1")).toBeNull();
    expect(await getMeal(env, wife.id, "m2")).not.toBeNull();
  });
});

describe("chat replies", () => {
  it("doesn't save a reply that failed schema enforcement", async () => {
    const user = (await resolveUser(env, "222"))!.id;
    const realFetch = globalThis.fetch;
    let reply = claudeReply("schema_enforcement_failed", "half a rep");
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) =>
      String(url instanceof Request ? url.url : url).startsWith("https://api.anthropic.com/") ? reply : realFetch(url, init));
    try {
      expect(await chat(env, user, "hi")).toBe("Sorry, my reply came back incomplete. Please try again.");
      expect(await loadChat(env, user)).toEqual([]);
      reply = claudeReply("end_turn", "Hello!");
      expect(await chat(env, user, "hi")).toBe("Hello!");
      expect(await loadChat(env, user)).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
