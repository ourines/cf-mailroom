// null is the explicit wildcard. An empty selection must stay invalid.
export function toggleDomain(current: string[] | null, domain: string | null) {
  if (domain === null) return null;
  return current?.includes(domain)
    ? current.filter(item => item !== domain)
    : [...(current ?? []), domain];
}

export function resendExamples(origin: string) {
  const message = {
    from: "Store <orders@example.com>",
    to: "user@example.net",
    subject: "Order received",
    text: "Thank you for your order.",
  };
  return {
    environment: `RESEND_BASE_URL=${origin}`,
    curl: `curl '${origin}/emails' \\
  -H "Authorization: Bearer $RESEND_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '${JSON.stringify(message, null, 2)}'`,
    node: `import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_API_KEY, {
  baseUrl: "${origin}",
});

const { data, error } = await resend.emails.send(${JSON.stringify(message, null, 2)});`,
  };
}
