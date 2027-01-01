import { z } from "zod";
import {
  MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_TOTAL_BYTES, MAX_MESSAGE_CHARS, MAX_SUBJECT_CHARS,
} from "../../shared/email-limits.ts";
import { normalizeAttachments, sendableAttachments } from "../email/attachments.ts";
import { type OutgoingEmail, validCustomHeaders } from "../email/send.ts";

const line = z.string().regex(/^[^\r\n\0]+$/).trim().min(1);
const email = line.pipe(z.email().max(254));
const sender = line.transform(value => {
  const match = /^([^<>]+)<([^<>]+)>$/.exec(value);
  return match
    ? { name: match[1].trim(), address: match[2].trim().toLowerCase() }
    : { address: value.toLowerCase() };
}).pipe(z.object({ name: line.optional(), address: email }));

const addresses = z.union([email, z.array(email).min(1)]);
const body = z.string().max(MAX_MESSAGE_CHARS).optional();
const message = z.object({
  from: sender,
  to: addresses.transform(value => Array.isArray(value) ? value : [value]).refine(list => list.length <= 10),
  subject: line.max(MAX_SUBJECT_CHARS),
  html: body,
  text: body,
  reply_to: addresses.optional(),
  replyTo: addresses.optional(),
  headers: z.custom<Record<string, string>>(validCustomHeaders).optional(),
  attachments: z.array(z.object({
    filename: line,
    content: z.string().min(1).max(4 * Math.ceil(MAX_ATTACHMENT_TOTAL_BYTES / 3)),
    content_type: line.optional(),
  })).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
});

function decode(content: string) {
  if (/\s/.test(content)) throw new Error("Invalid base64");
  const raw = atob(content);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const unsupportedFields = ["cc", "bcc", "scheduled_at", "scheduledAt", "template"];

export function parseEmail(input: unknown): OutgoingEmail | string {
  // Check the original payload before the schema strips unknown fields.
  if (input && typeof input === "object") {
    for (const field of unsupportedFields) {
      if (Object.hasOwn(input, field) && Reflect.get(input, field) != null) {
        return `The ${field} field is not supported yet.`;
      }
    }
  }
  const parsed = message.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return field ? `Invalid or missing ${String(field)} field.` : "Expected a JSON object.";
  }
  const { from, to, subject, html, text, reply_to, replyTo, headers, attachments } = parsed.data;
  if (!text?.trim() && !html?.trim()) return "Provide at least one non-empty text or HTML body.";
  try {
    const files = normalizeAttachments((attachments ?? []).map(file => ({
      filename: file.filename, content: decode(file.content), contentType: file.content_type,
    })));
    return {
      from, to, subject, html, text, replyTo: reply_to ?? replyTo, headers,
      attachments: sendableAttachments(files),
    };
  } catch {
    return "Attachments must contain valid base64 and fit within the attachment size limit.";
  }
}
