const oauth = "https://dash.cloudflare.com/oauth2/";
const rest = "https://api.cloudflare.com/client/v4";
const connectionKey = "cf_oauth_connection";
export const scopes = [
  "offline_access", "user-details.read", "zone.read", "zone-settings.read",
  "zone-settings.write", "email-routing-rule.read", "email-routing-rule.write",
  "email-sending.read", "email-sending.write",
];

interface Connection {
  access_token: string;
  refresh_token: string | null;
  expires_at: number;
  scope: string;
  connected_at: string;
  user_email: string | null;
  user_id: string | null;
  account_name: string | null;
}

export class ProviderError extends Error {
  status: number;

  constructor(status: number) {
    super("Cloudflare request failed");
    this.status = status;
  }
}

interface ApiResult<T> {
  result: T;
  success: boolean;
  result_info?: { total_pages?: number; total_count?: number };
}

export function apiClient(fetcher: typeof fetch, token: string) {
  return async function request<T>(path: string, body?: object | null): Promise<ApiResult<T>> {
    const response = await fetcher(rest + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new ProviderError(response.status);
    const data = await response.json<ApiResult<T>>();
    if (!data.success || data.result == null) throw new ProviderError(502);
    return data;
  };
}

export type CloudflareClient = ReturnType<typeof apiClient>;

export function configured(env: Env) {
  return Boolean(env.CLOUDFLARE_OAUTH_CLIENT_ID?.trim() && env.CLOUDFLARE_OAUTH_CLIENT_SECRET?.trim());
}

export function readConnection(env: Env) {
  return env.OAUTH_KV.get<Connection>(connectionKey, "json");
}

function oauthPost(env: Env, fetcher: typeof fetch, path: string, fields: Record<string, string>) {
  const auth = btoa(env.CLOUDFLARE_OAUTH_CLIENT_ID + ":" + env.CLOUDFLARE_OAUTH_CLIENT_SECRET);
  return fetcher(oauth + path, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Basic " + auth,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
  });
}

async function exchange(
  env: Env,
  fetcher: typeof fetch,
  fields: Record<string, string>,
  previous?: Connection,
): Promise<Connection> {
  const response = await oauthPost(env, fetcher, "token", fields);
  if (!response.ok) throw new ProviderError(response.status);
  const token = await response.json<{
    access_token: string; refresh_token?: string; expires_in: number; scope?: string;
  }>();
  if (typeof token.access_token !== "string" || !token.access_token ||
      !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new ProviderError(502);
  }
  const granted = (token.scope ?? previous?.scope ?? scopes.join(" ")).split(/\s+/);
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token || previous?.refresh_token || null,
    expires_at: Date.now() + token.expires_in * 1000,
    scope: scopes.filter((scope) => granted.includes(scope)).join(" "),
    connected_at: previous?.connected_at ?? new Date().toISOString(),
    user_email: previous?.user_email ?? null,
    user_id: previous?.user_id ?? null,
    account_name: previous?.account_name ?? null,
  };
}

export async function connect(
  env: Env, fetcher: typeof fetch, code: string, code_verifier: string, redirect_uri: string,
) {
  const connection = await exchange(env, fetcher, {
    grant_type: "authorization_code", code, code_verifier, redirect_uri,
  });
  const request = apiClient(fetcher, connection.access_token);
  const profile = await request<{ id: string; email: string }>("/user").catch(() => null);
  connection.user_email = profile?.result.email ?? null;
  connection.user_id = profile?.result.id ?? null;
  await env.OAUTH_KV.put(connectionKey, JSON.stringify(connection));
}

export async function connectedClient(env: Env, fetcher: typeof fetch) {
  if (!configured(env)) return null;
  let connection = await readConnection(env);
  if (!connection) return null;
  if (Date.now() >= connection.expires_at - 60_000 && connection.refresh_token) {
    const refreshed = await exchange(env, fetcher, {
      grant_type: "refresh_token", refresh_token: connection.refresh_token,
    }, connection).catch(() => null);
    if (!refreshed) return null;
    // A user may disconnect or authorize a different account during the exchange.
    const current = await readConnection(env);
    if (current?.access_token !== connection.access_token || current.refresh_token !== connection.refresh_token) {
      return null;
    }
    await env.OAUTH_KV.put(connectionKey, JSON.stringify(refreshed));
    connection = refreshed;
  }
  if (Date.now() >= connection.expires_at) return null;
  return apiClient(fetcher, connection.access_token);
}

export async function disconnect(env: Env, fetcher: typeof fetch) {
  const connection = await readConnection(env);
  if (connection && configured(env)) {
    const token = connection.refresh_token ?? connection.access_token;
    await oauthPost(env, fetcher, "revoke", { token }).catch(() => null);
  }
  await env.OAUTH_KV.delete(connectionKey);
}
