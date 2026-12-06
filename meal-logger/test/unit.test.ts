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
