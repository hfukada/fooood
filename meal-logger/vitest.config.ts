import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Inlined so the alias reaches the OAuth library's import; external node_modules skip aliases.
  test: { server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } } },
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./test/cloudflare-workers-stub.ts", import.meta.url)) } },
});
