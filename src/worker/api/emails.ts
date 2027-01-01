import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ApiKeyMetadata } from "../../shared/api-keys.ts";
import { sendEmail } from "../email/send.ts";
import { claimDailySendBudget } from "../email/send-budget.ts";
import { authenticateApiKey } from "./api-keys.ts";
import { parseEmail } from "./email-input.ts";

function failure(statusCode: number, name: string, message: string) {
  return Response.json({ statusCode, name, message }, { status: statusCode });
}

function invalid(message: string, status = 422) {
  return failure(status, "validation_error", message);
}

async function touchKey(db: D1Database, id: string) {
  await db.prepare(
    "UPDATE api_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
  ).bind(id).run();
}

async function previousSend(db: D1Database, keyId: string, token: string) {
  return db.prepare(
    "SELECT id FROM api_email_logs WHERE api_key_id = ? AND idempotency_key = ? AND status = 'sent'",
  ).bind(keyId, token).first<{ id: string }>();
}

type EmailEnv = {
  Bindings: Env;
  Variables: { key: ApiKeyMetadata; token: string | null };
};

export const emails = new Hono<EmailEnv>();
const limitBody: MiddlewareHandler<EmailEnv> = bodyLimit({
  maxSize: 6 * 1024 * 1024,
  onError: () => invalid("Email request is too large."),
});

emails.onError(() => failure(500, "internal_server_error", "Could not process this email."));

emails.on("POST", ["/emails", "/api/v1/emails"],
  async (c, next) => {
    const auth = c.req.header("Authorization");
    if (!auth) return failure(401, "missing_api_key", "Missing API key in the authorization header.");
    const match = /^Bearer +([^\s]+)$/i.exec(auth);
    const key = match && await authenticateApiKey(c.env.DB, match[1]);
    if (!key) return failure(401, "invalid_api_key", "API key is invalid or revoked.");

    const touch = touchKey(c.env.DB, key.id).catch(() => {});
    try {
      // Hono throws when a request has no execution context.
      c.executionCtx.waitUntil(touch);
    } catch {
      await touch;
    }

    const token = c.req.header("Idempotency-Key")?.trim() ?? null;
    if (token !== null) {
      if (!token || token.length > 256) return invalid("Idempotency-Key must be 1 to 256 characters.");
      const sent = await previousSend(c.env.DB, key.id, token);
      if (sent) return c.json({ id: sent.id });
    }
    c.set("key", key);
    c.set("token", token);
    await next();
  },
  limitBody,
  async c => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return invalid("Malformed JSON.", 400);
    }
    const mail = parseEmail(input);
    if (typeof mail === "string") return invalid(mail);
    const { key, token } = c.var;
    const { DB } = c.env;
    const domain = mail.from.address.split("@")[1];
    if ((key.allowed_domains && !key.allowed_domains.includes(domain)) ||
        !await DB.prepare("SELECT 1 FROM domains WHERE name = ? AND status = 'active'").bind(domain).first()) {
      return invalid("Sender domain is not active or not allowed for this API key.", 403);
    }

    // The unique index elects one sender before quota is charged. A failed
    // row with no error is an unconfirmed reservation, hidden from the log.
    // Never release it on ambiguous database errors after provider acceptance.
    const id = crypto.randomUUID();
    const claimed = await DB.prepare(
      `INSERT INTO api_email_logs
       (id, api_key_id, idempotency_key, from_address, from_name, to_addresses, subject, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'failed') ON CONFLICT DO NOTHING RETURNING id`,
    ).bind(id, key.id, token, mail.from.address, mail.from.name ?? null, JSON.stringify(mail.to), mail.subject)
      .first<{ id: string }>();
    if (!claimed) {
      const sent = token && await previousSend(DB, key.id, token);
      if (sent) return c.json({ id: sent.id });
      return failure(409, "concurrent_idempotent_requests", "A send with this Idempotency-Key is in progress.");
    }

    let budget = false;
    try {
      budget = await claimDailySendBudget(c.env, `api_key:${key.id}`, key.daily_limit);
    } finally {
      // Before contacting the provider, both a denial and an outage are safe to retry.
      if (!budget) await DB.prepare("DELETE FROM api_email_logs WHERE id = ?").bind(id).run();
    }
    if (!budget) {
      return failure(429, "rate_limit_exceeded", "Daily send limit exceeded for this API key.");
    }

    let messageId: string;
    try {
      ({ messageId } = await sendEmail(c.env, mail));
    } catch {
      const error = "The email provider could not send this message.";
      await DB.prepare(
        "UPDATE api_email_logs SET error = ?, idempotency_key = NULL WHERE id = ?",
      ).bind(error, id).run();
      return failure(502, "application_error", error);
    }
    await DB.prepare("UPDATE api_email_logs SET status = 'sent', message_id = ? WHERE id = ?")
      .bind(messageId, id).run();
    return c.json({ id });
  },
);
