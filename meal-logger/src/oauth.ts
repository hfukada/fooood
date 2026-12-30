// OAuth 2.1 for the MCP server: this Worker is the authorization server and /mcp is its one protected resource.
// The library (@cloudflare/workers-oauth-provider) serves discovery, client registration and tokens, keeping them in OAUTH_KV.
// /oauth/authorize is ours: the user signs in with Google (src/auth.ts) and approves the client on a consent page.
import { AuthorizationError, CimdFetchError, type ConsentDescription, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { authenticate, crossOrigin, getOrCreateUser } from "./auth";
import type { Env } from "./env";
import { type McpProps, mcpHandler } from "./mcp";

export const MCP_PATH = "/mcp";
export const SCOPES = ["read", "write"];

/** The library's options are fixed per instance, so build one per PUBLIC_URL (one in practice). */
const providers = new Map<string, OAuthProvider<Env>>();
export function oauthProvider(env: Env, defaultHandler: ExportedHandler<Env>): OAuthProvider<Env> {
  const origin = (env.PUBLIC_URL || "https://fooood.oog.fukada.us").replace(/\/$/, "");
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: MCP_PATH,
      apiHandler: mcpHandler,
      defaultHandler,
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: SCOPES,
      resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin], resource_name: "fooood meal log" },
    });
    providers.set(origin, p);
  }
  return p;
}

const escape = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const html = (body: string, status = 200, headers = new Headers()) => {
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>fooood</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1.2rem;margin-right:.5rem}</style>
${body}`,
    { status, headers },
  );
};

function consentPage(d: ConsentDescription, handle: string, email: string) {
  const name = escape(d.clientName || d.clientId);
  const origin = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  return `<h1>Allow ${name} to use your meal log?</h1>
<p>Signed in as <strong>${escape(email)}</strong>.</p>
<p>${name} will be able to read your meals, daily totals, My foods, goals and profile.</p>
<p>${origin} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>" : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <p><label><input type="checkbox" name="write" value="1" checked> Also let it log, edit and delete meals, change My foods and change your goals and profile.</label></p>
  <button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button>
</form>`;
}

/** Errors the user should see: redirect back to the client only when the library says its redirect URI is trusted. */
function authorizeError(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError) return html(`<p>${escape(e.description)}</p><p>Start connecting again from the app.</p>`, 400);
  if (e instanceof CimdFetchError) return html("<p>This app could not be verified.</p>", 400);
  throw e;
}

export const oauthRoutes = new Hono<{ Bindings: Env }>();

oauthRoutes.get("/authorize", async (c) => {
  try {
    const oauth = c.env.OAUTH_PROVIDER;
    const request = await oauth.parseAuthRequest(c.req.raw);
    const auth = await authenticate(c);
    if ("status" in auth) {
      if (auth.status === 403) return html("<p>This account is not allowed to use this app.</p>", 403);
      const here = new URL(c.req.url);
      return c.redirect(`/auth/login?next=${encodeURIComponent(here.pathname + here.search)}`);
    }
    const details = await oauth.describeConsent(request); // before beginConsent: a failed lookup leaves nothing in KV
    const consent = await oauth.beginConsent(request);
    return html(consentPage(details, consent.handle, auth.email), 200, consent.headers);
  } catch (e) {
    return authorizeError(e);
  }
});

oauthRoutes.post("/authorize", async (c) => {
  try {
    // Only the consent form on this origin may approve; a page on another subdomain must not post it for you.
    if (crossOrigin(c.req.raw)) return html("<p>This request didn't come from the consent page. Start connecting again from the app.</p>", 403);
    const oauth = c.env.OAUTH_PROVIDER;
    const auth = await authenticate(c);
    if ("status" in auth) return html("<p>You were signed out. Start connecting again from the app.</p>", auth.status);
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const write = form.get("write") === "1";
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: write ? SCOPES : ["read"] });
    const user = await getOrCreateUser(c.env, auth.email);
    const props: McpProps = { userId: user.id, email: user.email, write };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata: { email: user.email },
      scope: approved.request.scope,
      props,
    });
    approved.headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return authorizeError(e);
  }
});
