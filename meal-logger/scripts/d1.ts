// D1 access for one-off scripts, through the wrangler CLI (uses your `wrangler login`).
import { execFileSync } from "node:child_process";

/** "--remote" when the script was run with --remote, else "--local". */
export const target = process.argv.includes("--remote") ? "--remote" : "--local";

/** Runs SQL (one or more statements) and returns the first statement's rows. Throws on any failure. */
export function d1(sql: string): Record<string, unknown>[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "meal-logger", target, "--json", "--command", sql], { encoding: "utf8" });
  const parsed = JSON.parse(out) as { results: Record<string, unknown>[]; success: boolean }[];
  if (!parsed.every((p) => p.success)) throw new Error(`D1 query failed: ${out}`);
  return parsed[0]?.results ?? [];
}

/** SQL literal. Only for these scripts' own values; strings are quoted with '' escaping. */
export const q = (v: unknown) => (v == null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
