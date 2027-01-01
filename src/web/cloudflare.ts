import type { CloudflareZone, InboxSetupInput } from "../shared/cloudflare.ts";

// The workspace polls other inbox data. Provider queries must only run on user action.
export const cloudflareQueryOptions = {
  refetchInterval: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

export function splitInboxInput(raw: string, zones: readonly Pick<CloudflareZone, "id" | "name">[]) {
  const at = raw.indexOf("@");
  if (at < 0) return null;
  const localPart = raw.slice(0, at).trim().toLowerCase();
  const domainPart = raw.slice(at + 1).trim().toLowerCase();
  if (!domainPart || /\s/.test(domainPart)) return { localPart, selected: null, custom: null };
  const match = zones.find((zone) => zone.name.toLowerCase() === domainPart);
  return match
    ? { localPart, selected: match.id, custom: "" }
    : { localPart, selected: "custom", custom: domainPart };
}

export function confirmedReplacement(
  current: InboxSetupInput, submitted: InboxSetupInput | undefined, confirmed: boolean,
): InboxSetupInput | null {
  if (!confirmed || !submitted || current.zone_id !== submitted.zone_id ||
      current.domain !== submitted.domain || current.local_part !== submitted.local_part) return null;
  return { ...current, replace_existing_rule: true };
}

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
