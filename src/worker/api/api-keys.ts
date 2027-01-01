import { Hono } from "hono";
import { z } from "zod";
import type { ApiEmailLog, ApiKeyMetadata } from "../../shared/api-keys.ts";
import { isDomainName } from "../../shared/inbox-address.ts";
import { rawFingerprint } from "../email/rules.ts";

type KeyRow = Omit<ApiKeyMetadata, "allowed_domains"> & { allowed_domains: string | null };
type LogRow = Omit<ApiEmailLog, "to_addresses"> & { to_addresses: string };

const keyColumns = "id, name, key_prefix, allowed_domains, daily_limit, revoked_at, last_used_at, created_at";
const input = z.object({
  name: z.string().trim().min(1).max(100),
  daily_limit: z.int().min(1).max(10000).default(100),
  allowed_domains: z.array(z.string().trim().toLowerCase().refine(isDomainName)).nullish(),
});

function metadata(row: KeyRow): ApiKeyMetadata {
  return { ...row, allowed_domains: row.allowed_domains === null ? null : JSON.parse(row.allowed_domains) };
}

function hashKey(key: string) {
  return rawFingerprint(new TextEncoder().encode(key));
}

export async function authenticateApiKey(db: D1Database, token: string) {
  const row = await db.prepare(
    `SELECT ${keyColumns} FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL`,
  ).bind(await hashKey(token)).first<KeyRow>();
  return row && metadata(row);
}

export const apiKeys = new Hono<{ Bindings: Env }>();

apiKeys.get("/", async c => {
  const rows = await c.env.DB.prepare(
    `SELECT ${keyColumns} FROM api_keys ORDER BY created_at DESC`,
  ).all<KeyRow>();
  return c.json(rows.results.map(metadata));
});

apiKeys.post("/", async c => {
  c.header("Cache-Control", "private, no-store");
  const parsed = input.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Enter a name, valid domains and a daily limit from 1 to 10,000." }, 400);
  }
  const { name, daily_limit, allowed_domains } = parsed.data;
  const domains = allowed_domains?.length ? JSON.stringify([...new Set(allowed_domains)]) : null;
  const random = crypto.getRandomValues(new Uint8Array(32));
  const key = "mr_live_" + btoa(String.fromCharCode(...random))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const row = await c.env.DB.prepare(
    `INSERT INTO api_keys (id, name, key_prefix, key_hash, allowed_domains, daily_limit)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING ${keyColumns}`,
  ).bind(crypto.randomUUID(), name, key.slice(0, 16), await hashKey(key), domains, daily_limit).first<KeyRow>();
  if (!row) return c.json({ error: "Could not create an API key." }, 500);
  return c.json({ ...metadata(row), key }, 201);
});

apiKeys.delete("/:id", async c => {
  const row = await c.env.DB.prepare(
    `UPDATE api_keys SET revoked_at = coalesce(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     WHERE id = ? RETURNING id`,
  ).bind(c.req.param("id")).first<{ id: string }>();
  return row ? c.json(row) : c.json({ error: "API key not found." }, 404);
});

apiKeys.get("/logs", async c => {
  const requested = Number(c.req.query("limit"));
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(50, requested) : 50;
  const key = c.req.query("api_key_id");
  const rows = await c.env.DB.prepare(
    `SELECT id, api_key_id, from_address, from_name, to_addresses, subject, status, message_id, error, created_at
     FROM api_email_logs WHERE ${key ? "api_key_id = ? AND" : ""} (status = 'sent' OR error IS NOT NULL)
     ORDER BY created_at DESC LIMIT ?`,
  ).bind(...(key ? [key, limit] : [limit])).all<LogRow>();
  return c.json(rows.results.map((row): ApiEmailLog => ({
    ...row, to_addresses: JSON.parse(row.to_addresses),
  })));
});
