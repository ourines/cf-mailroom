// The workspace polls other inbox data. Provider queries must only run on user action.
export const cloudflareQueryOptions = {
  refetchInterval: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

export function oauthFeedback(params: URLSearchParams) {
  const status = params.get("cf_oauth");
  if (status !== "connected" && status !== "error") return null;
  const remaining = new URLSearchParams(params);
  remaining.delete("cf_oauth");
  remaining.delete("cf_reason");
  if (remaining.get("settings") === "domains") remaining.delete("settings");
  const reason = params.get("cf_reason");
  const connected = status === "connected";
  const message = connected ? "Cloudflare connected."
    : reason === "invalid_state" ? "This connection link expired or was already used. Connect again."
    : reason === "authorization_denied" ? "Cloudflare authorization was cancelled."
    : "Couldn’t connect to Cloudflare. Try connecting again.";
  return { connected, message, remaining };
}
