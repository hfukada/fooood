import Anthropic from "@anthropic-ai/sdk";
import type { Env } from "../env";

export const client = (env: Env) => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 25_000 });

/**
 * Opt in to server-side refusal fallbacks: if the model declines a request, the
 * API retries it on a fallback model inside the same call.
 */
export const fallback = () => ({ betas: ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[], fallbacks: "default" as const });

export function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
}
