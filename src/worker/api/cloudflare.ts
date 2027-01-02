import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { CLOUDFLARE_OAUTH_CALLBACK_PATH as callbackPath } from "../../shared/cloudflare-oauth.ts";
import type { CloudflareStatus } from "../../shared/cloudflare.ts";
import {
  configured, connect, connectedClient, disconnect, ProviderError, readConnection, scopes,
} from "./cloudflare-client.ts";
import { listZones, parseSetupInput, setupInbox } from "./cloudflare-inbox.ts";

const stateTtl = 600;
const defaultReturn = "/?settings=domains";
const reconnect = { error: "Cloudflare is not connected", reconnect_required: true };

interface OAuthState {
  code_verifier: string;
  return_to: string;
  created_at: number;
}

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function safeReturn(path?: string) {
  if (!path?.startsWith("/") || path.startsWith("//") || /[\\\x00-\x1f\x7f]/.test(path)) {
    return defaultReturn;
  }
  try {
    const url = new URL(path, "https://example.com");
    if (url.pathname.startsWith("//")) return defaultReturn;
    return url.pathname + url.search + url.hash;
  } catch {
    return defaultReturn;
  }
}

function workerName(env: Env) {
  return env.CLOUDFLARE_WORKER_NAME?.trim() || "mailroom";
}

export function createCloudflareApi(fetcher: typeof fetch = fetch) {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  app.onError((error, c) => {
    if (error instanceof ProviderError && error.status === 401) return c.json(reconnect, 401);
    return c.json({ error: "Couldn’t reach Cloudflare. Try again." }, 502);
  });

  app.get("/status", async (c) => {
    const enabled = configured(c.env);
    const connection = enabled ? await readConnection(c.env) : null;
    return c.json<CloudflareStatus>({
      configured: enabled,
      connected: Boolean(connection),
      user_email: connection?.user_email ?? null,
      connected_at: connection?.connected_at ?? null,
      scopes: connection?.scope.split(" ").filter(Boolean) ?? [],
      worker_name: workerName(c.env),
    });
  });

  app.get("/oauth/start", async (c) => {
    if (!configured(c.env)) return c.json({ error: "Cloudflare OAuth is not configured" }, 503);
    const { origin, protocol, hostname } = new URL(c.req.url);
    const from = c.req.header("Origin");
    const site = c.req.header("Sec-Fetch-Site");
    const local = protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1");
    if ((!local && protocol !== "https:") || (from !== undefined && from !== origin) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) {
      return c.json({ error: "Start authorization from this site" }, 403);
    }
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const saved: OAuthState = {
      code_verifier: verifier, return_to: safeReturn(c.req.query("return_to")), created_at: Date.now(),
    };
    await c.env.OAUTH_KV.put("cf_oauth_state:" + state, JSON.stringify(saved), { expirationTtl: stateTtl });
    setCookie(c, "cf_oauth_state", state, {
      path: callbackPath, httpOnly: true, secure: !local, sameSite: "Lax", maxAge: stateTtl,
    });
    const params = new URLSearchParams({
      client_id: c.env.CLOUDFLARE_OAUTH_CLIENT_ID!.trim(),
      redirect_uri: origin + callbackPath, response_type: "code", scope: scopes.join(" "),
      state, code_challenge_method: "S256", code_challenge: base64url(new Uint8Array(digest)),
    });
    return c.redirect("https://dash.cloudflare.com/oauth2/auth?" + params);
  });

  app.get(callbackPath.slice("/api/cloudflare".length), async (c) => {
    const { origin } = new URL(c.req.url);
    let returnTo = defaultReturn;
    const finish = (reason?: string) => {
      const target = new URL(returnTo, origin);
      target.searchParams.delete("cf_reason");
      target.searchParams.set("cf_oauth", reason ? "error" : "connected");
      if (reason) target.searchParams.set("cf_reason", reason);
      return c.redirect(target.pathname + target.search + target.hash);
    };
    const { state, code, error } = c.req.query();
    if (!state || !/^[\w-]{43}$/.test(state) || state !== getCookie(c, "cf_oauth_state")) {
      return finish("invalid_state");
    }
    deleteCookie(c, "cf_oauth_state", { path: callbackPath });
    try {
      const key = "cf_oauth_state:" + state;
      const saved = await c.env.OAUTH_KV.get<OAuthState>(key, "json");
      if (!saved) return finish("invalid_state");
      const expired = Date.now() - saved.created_at >= stateTtl * 1000;
      if (!expired) returnTo = safeReturn(saved.return_to);
      await c.env.OAUTH_KV.delete(key);
      if (expired) return finish("invalid_state");
      if (error) return finish("authorization_denied");
      if (!code || !configured(c.env)) return finish("invalid_request");
      await connect(c.env, fetcher, code, saved.code_verifier, origin + callbackPath);
      return finish();
    } catch (err) {
      const provider = err instanceof ProviderError ? err : null;
      console.error("cloudflare_oauth_callback_failed", {
        stage: provider?.stage ?? "callback",
        status: provider?.status ?? null,
        oauth_error: provider?.oauthError ?? null,
        err_name: err instanceof Error ? err.name : typeof err,
      });
      return finish("connection_failed");
    }
  });

  app.post("/disconnect", async (c) => {
    await disconnect(c.env, fetcher);
    return c.json({ ok: true });
  });

  app.get("/zones", async (c) => {
    const client = await connectedClient(c.env, fetcher);
    if (!client) return c.json(reconnect, 401);
    return c.json({ zones: await listZones(client) });
  });

  app.post("/setup-inbox", async (c) => {
    const input = parseSetupInput(await c.req.json().catch(() => null));
    if (!input) return c.json({ error: "Enter a valid domain and inbox prefix." }, 400);
    const client = await connectedClient(c.env, fetcher);
    if (!client) return c.json(reconnect, 401);
    const result = await setupInbox(client, c.env.DB, input, workerName(c.env));
    return c.json(result.body, result.status);
  });

  return app;
}
