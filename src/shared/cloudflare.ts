import type { Domain, Mailbox } from "./types";

export interface CloudflareStatus {
  configured: boolean;
  connected: boolean;
  user_email: string | null;
  connected_at: string | null;
  scopes: string[];
  worker_name: string;
}

export interface CloudflareZone {
  id: string;
  name: string;
  routing_enabled: boolean | "unknown";
  routing_status: string;
  sending_enabled: boolean | "unknown";
  sending_subdomain_id: string | null;
}

export interface InboxSetupInput {
  zone_id?: string;
  domain: string;
  local_part: string;
  replace_existing_rule?: boolean;
}

interface Step<T extends string> {
  status: T | "failed" | "skipped";
  detail: string;
}

export interface InboxSetupSteps {
  routing: Step<"already_enabled" | "enabled">;
  rule: Step<"created" | "replaced" | "already_configured" | "conflict">;
  sending: Step<"ready" | "enabled_pending_dns" | "manual_action_required">;
  registration: Step<"registered">;
}

export interface InboxSetupResult {
  domain: Domain;
  mailbox: Mailbox;
  steps: InboxSetupSteps;
}
