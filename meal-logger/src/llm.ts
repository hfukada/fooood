import Anthropic from "@anthropic-ai/sdk";
import type { Env } from "./env";

export interface ClientOptions {
  /** Milliseconds. */
  timeout?: number;
  maxRetries?: number;
}

export const client = (env: Env, opts: ClientOptions = {}) => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, ...opts });

/**
 * Opt in to server-side refusal fallbacks: if a safety classifier declines, the
 * API retries on a fallback model inside the same call.
 */
export const fallback = () => ({ betas: ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[], fallbacks: "default" as const });

const INCOMPLETE = "The reply came back incomplete. Please try again.";

/** For `.parse(...).catch(badJson)`: the SDK throws on cut-short JSON before stop_reason can be checked. */
export function badJson(e: unknown): never {
  if (e instanceof Anthropic.AnthropicError && e.message.startsWith("Failed to parse structured output")) throw new Error(INCOMPLETE, { cause: e });
  throw e;
}

/** The model never matched the schema; the response must be discarded. (Widened to string: the SDK's types may lack it.) */
export const schemaFailed = (res: { stop_reason: string | null }) => res.stop_reason === "schema_enforcement_failed";

export function assertSchema(res: { stop_reason: string | null }): void {
  if (schemaFailed(res)) throw new Error(INCOMPLETE);
}

export function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
}
