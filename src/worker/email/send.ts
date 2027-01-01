/**
 * Outbound mail via Cloudflare Email Sending (send_email binding).
 * Callers only see this interface, so swapping providers (e.g. Resend)
 * means reimplementing this one function.
 */
/** Matches the `attachments` entries accepted by the send_email binding. */
export interface OutgoingAttachment {
  /** Raw text or binary content (never base64 on the Workers binding). */
  content: string | ArrayBuffer | ArrayBufferView;
  filename: string;
  type: string;
  disposition: "attachment" | "inline";
  contentId?: string;
}

export interface OutgoingEmail {
  from: { address: string; name?: string };
  to: string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | string[];
  headers?: Record<string, string>;
  attachments?: OutgoingAttachment[];
  /** RFC Message-ID of the message being replied to */
  inReplyTo?: string;
  /** Full References chain, oldest first */
  references?: string[];
  /** Set for agent-sent mail so recipients' auto-responders stay quiet (RFC 3834) */
  autoSubmitted?: "auto-replied" | "auto-generated";
  /** Durable send-attempt id for tracing an ambiguous send in provider logs. */
  attemptId?: string;
}

export interface SendEmailEnv {
  EMAIL: OutboundEmailBinding;
}

export interface SendResult {
  /**
   * Message-ID assigned by Cloudflare (it cannot be set manually), stored so
   * future inbound replies can be matched back to this thread via References.
   */
  messageId: string;
}

const reservedHeaders = new Set([
  "from", "to", "cc", "bcc", "subject", "reply-to", "date", "message-id", "mime-version",
  "content-type", "content-transfer-encoding", "dkim-signature", "received", "return-path",
  "authentication-results", "in-reply-to", "references", "auto-submitted", "x-mailroom-attempt",
]);

export function validCustomHeaders(headers: unknown): headers is Record<string, string> {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
  return Object.entries(headers).every(([name, value]) =>
    /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(name) && !reservedHeaders.has(name.toLowerCase()) &&
    typeof value === "string" && !/[\r\n\0]/.test(value)
  );
}

export async function sendEmail(env: SendEmailEnv, mail: OutgoingEmail): Promise<SendResult> {
  // Compose also supports attachment-only messages with an empty text part.
  if (!mail.text?.trim() && !mail.html?.trim() && !mail.attachments?.length) {
    throw new Error("A message body is required");
  }
  if (mail.headers !== undefined && !validCustomHeaders(mail.headers)) {
    throw new Error("Invalid or reserved email header");
  }
  const replyTo = Array.isArray(mail.replyTo) ? mail.replyTo.join(", ") : mail.replyTo;
  if (replyTo && /[\r\n]/.test(replyTo)) throw new Error("Invalid reply address");
  const headers: Record<string, string> = { ...mail.headers };
  if (mail.inReplyTo) headers["In-Reply-To"] = mail.inReplyTo;
  if (mail.references?.length) headers["References"] = mail.references.join(" ");
  if (mail.autoSubmitted) headers["Auto-Submitted"] = mail.autoSubmitted;
  if (mail.attemptId) headers["X-Mailroom-Attempt"] = mail.attemptId;

  const result = await env.EMAIL.send({
    from: mail.from.name
      ? { email: mail.from.address, name: mail.from.name }
      : mail.from.address,
    to: mail.to,
    subject: mail.subject,
    ...(mail.text !== undefined ? { text: mail.text } : {}),
    ...(mail.html !== undefined ? { html: mail.html } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(mail.attachments?.length ? { attachments: mail.attachments } : {}),
    headers,
  });

  const messageId = result.messageId.startsWith("<")
    ? result.messageId
    : `<${result.messageId}>`;
  return { messageId };
}
