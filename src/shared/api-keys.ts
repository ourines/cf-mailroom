export interface ApiKeyInput {
  name: string;
  allowed_domains?: string[] | null;
  daily_limit?: number;
}

export interface ApiKeyMetadata extends Required<ApiKeyInput> {
  id: string;
  key_prefix: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface ApiEmailLog {
  id: string;
  api_key_id: string;
  from_address: string;
  from_name: string | null;
  to_addresses: string[];
  subject: string;
  status: "sent" | "failed";
  message_id: string | null;
  error: string | null;
  created_at: string;
}
