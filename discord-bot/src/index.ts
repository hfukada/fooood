// Standalone Worker entry. When mounted inside the web app instead, call
// handleDiscord from its router for /discord/interactions.
import type { Env } from "./env";
import { handleDiscord } from "./discord/handler";

export { handleDiscord };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/discord/interactions" || pathname === "/") return handleDiscord(request, env, ctx);
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
