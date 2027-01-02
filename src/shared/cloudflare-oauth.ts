export const CLOUDFLARE_OAUTH_CALLBACK_PATH = "/api/cloudflare/oauth/callback";

export const CLOUDFLARE_OAUTH_SCOPES = [
  "offline_access", "user-details.read", "zone.read", "zone-settings.read",
  "zone-settings.write", "dns.read", "dns.write",
  "email-routing-rule.read", "email-routing-rule.write",
  "email-sending.read", "email-sending.write",
] as const;

// Cloudflare adds this protocol scope when registering the refresh_token grant.
export const CLOUDFLARE_OAUTH_CLIENT_SCOPES = CLOUDFLARE_OAUTH_SCOPES.filter(
  (scope) => scope !== "offline_access",
);
