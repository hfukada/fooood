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

export function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
}
