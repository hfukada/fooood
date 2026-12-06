import { describe, expect, it } from "vitest";
import { verifyDiscordRequest } from "../src/discord/verify";
import { localDate, localDayRange, parseLocalDateTime, tzOffsetMinutes } from "../src/time";
import { parseUserMap } from "../src/discord/users";
import { keypair, sign } from "./helpers";

describe("signature", () => {
  it("accepts a valid signature and rejects tampering", async () => {
    const { pubHex, priv } = await keypair();
    const body = '{"type":1}', ts = "1700000000";
    const sig = await sign(priv, ts + body);
    expect(await verifyDiscordRequest(pubHex, sig, ts, body)).toBe(true);
    expect(await verifyDiscordRequest(pubHex, sig, ts, body + " ")).toBe(false);
    expect(await verifyDiscordRequest(pubHex, null, ts, body)).toBe(false);
    expect(await verifyDiscordRequest(pubHex, "zz", ts, body)).toBe(false);
  });
});

describe("time", () => {
  it("computes local day ranges across DST", () => {
    expect(tzOffsetMinutes(new Date("2026-07-01T12:00:00Z"), "America/Los_Angeles")).toBe(-420);
    expect(localDayRange("2026-12-05", "2026-12-05", "America/Los_Angeles")).toEqual({ start: "2026-12-05T08:00:00.000Z", end: "2026-12-06T08:00:00.000Z" });
    // Spring forward day is 23 hours long
    expect(localDayRange("2026-03-08", "2026-03-08", "America/Los_Angeles")).toEqual({ start: "2026-03-08T08:00:00.000Z", end: "2026-03-09T07:00:00.000Z" });
    expect(localDate(new Date("2026-12-05T05:00:00Z"), "America/Los_Angeles")).toBe("2026-12-04");
    expect(parseLocalDateTime("2026-12-04T12:30", "Asia/Tokyo")!.toISOString()).toBe("2026-12-04T03:30:00.000Z");
  });
});

describe("user map", () => {
  it("parses and lowercases", () => {
    const m = parseUserMap(" 111:Me@Gmail.com , 222:wife@gmail.com,bad");
    expect(m.get("111")).toBe("me@gmail.com");
    expect(m.get("222")).toBe("wife@gmail.com");
    expect(m.size).toBe(2);
  });
});

import { suggestGoals } from "../src/goals";
describe("goal suggestions", () => {
  const base = { weight_kg: 63, height_cm: 170, age: 30, sex: "male" as const, training_hours_week: 5, target_weight_kg: null };
  it("moves calories gently toward a target weight and raises protein when losing", () => {
    const keep = suggestGoals(base), lose = suggestGoals({ ...base, target_weight_kg: 60 }), gain = suggestGoals({ ...base, target_weight_kg: 66 });
    expect(keep.goals.calories.min! - lose.goals.calories.min!).toBeGreaterThanOrEqual(300);
    expect(keep.goals.calories.min! - lose.goals.calories.min!).toBeLessThanOrEqual(400);
    expect(lose.goals.protein_g).toEqual({ min: 115, max: 140 }); // 1.8-2.2 g/kg
    expect(gain.goals.calories.min!).toBeGreaterThan(keep.goals.calories.min!);
    expect(suggestGoals({ ...base, target_weight_kg: 63.5 }).goals).toEqual(keep.goals); // under 1 kg: maintain
  });
  it("uses age and sex for calcium and vitamin K, and hours for carbs", () => {
    expect(suggestGoals({ ...base, sex: "female", age: 55 }).goals.calcium_mg).toEqual({ min: 1200, max: 2000 });
    expect(suggestGoals({ ...base, sex: "female" }).goals.vitamin_k_mcg).toEqual({ min: 90, max: null });
    expect(suggestGoals({ ...base, training_hours_week: null }).goals.carbs_g).toEqual({ min: 190, max: 315 }); // 3-5 g/kg
    expect(suggestGoals({ ...base, training_hours_week: 10 }).goals.carbs_g).toEqual({ min: 380, max: 630 }); // 6-10 g/kg
  });
});
