import type { CloudflareZone, InboxSetupInput, InboxSetupSteps } from "../../shared/cloudflare.ts";
import { isDomainName, isLocalPart } from "../../shared/inbox-address.ts";
import type { Domain, Mailbox } from "../../shared/types.ts";
import { type CloudflareClient, ProviderError } from "./cloudflare-client.ts";

interface Zone { id: string; name: string; status?: string }
interface Routing { name?: string; enabled: boolean; status?: string }
interface Sender { id?: string; tag?: string; name: string; enabled: boolean }
interface Rule {
  tag?: string;
  id?: string;
  name?: string;
  priority?: number;
  enabled: boolean;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,64}$/.test(id);

export function parseSetupInput(body: Partial<InboxSetupInput> | null): InboxSetupInput | null {
  if (typeof body?.domain !== "string" || typeof body.local_part !== "string") return null;
  const { zone_id } = body;
  const domain = body.domain.trim().toLowerCase();
  const local_part = body.local_part.trim().toLowerCase();
  if (!isDomainName(domain) || !isLocalPart(local_part) || (zone_id !== undefined && !validId(zone_id))) {
    return null;
  }
  return { zone_id, domain, local_part, replace_existing_rule: body.replace_existing_rule === true };
}

async function* pages<T>(request: CloudflareClient, path: string, limit: number) {
  for (let page = 1; page <= limit; page++) {
    const suffix = page === 1 && path.endsWith("/rules") ? "" : "&page=" + page;
    const url = path + (path.includes("?") ? "&" : "?") + "per_page=50" + suffix;
    const { result, result_info } = await request<T[]>(url);
    if (!Array.isArray(result)) throw new ProviderError(502);
    yield result;
    const total = result_info?.total_pages;
    const count = result_info?.total_count;
    if (total != null ? page >= total : count != null ? page * 50 >= count : result.length < 50) return;
  }
  // Never create a rule if we could not inspect the entire list.
  if (path.endsWith("/rules")) throw new ProviderError(502);
}

async function findSender(request: CloudflareClient, path: string, domain: string) {
  const { result } = await request<Sender[]>(path);
  return result.find((item) => item.name.toLowerCase() === domain);
}

export async function listZones(request: CloudflareClient) {
  const zones: Zone[] = [];
  for await (const batch of pages<Zone>(request, "/zones?status=active", 5)) {
    zones.push(...batch.filter((zone) => !zone.status || zone.status === "active"));
  }
  const results: CloudflareZone[] = [];
  let next = 0;
  async function load() {
    while (next < Math.min(zones.length, 250)) {
      const index = next++;
      const { id, name } = zones[index];
      const path = "/zones/" + encodeURIComponent(id) + "/email";
      const routing = await request<Routing>(path + "/routing").catch(() => null);
      const sender = await findSender(request, path + "/sending/subdomains", name.toLowerCase())
        .catch(() => null);
      results[index] = {
        id, name,
        routing_enabled: routing?.result.enabled ?? "unknown",
        routing_status: routing?.result.status ?? "unknown",
        sending_enabled: sender === null ? "unknown" : sender?.enabled ?? false,
        sending_subdomain_id: sender?.id ?? sender?.tag ?? null,
      };
    }
  }
  await Promise.all(Array.from({ length: 5 }, load));
  return results;
}

// Check for conflicts before making any writes, including enabling routing DNS.
async function planRule(
  request: CloudflareClient, path: string, address: string, worker: string, replaceExisting?: boolean,
) {
  for await (const batch of pages<Rule>(request, path, 100)) {
    const rule = batch.find((item) => item.matchers.some((m) =>
      m.type === "literal" && m.field === "to" && m.value?.toLowerCase() === address,
    ));
    if (!rule) continue;
    if (rule.matchers.length !== 1) throw new ProviderError(502);
    const action = rule.actions[0];
    if (rule.enabled === true && action?.type === "worker" && action.value?.[0] === worker) {
      return { status: "already_configured", detail: "Already routed to " + worker + "." } as const;
    }
    if (replaceExisting !== true) {
      const detail = !rule.enabled ? "Rule is currently disabled."
        : action?.type === "forward" && action.value?.length ? "Forwards mail to " + action.value.join(", ") + "."
        : action?.type === "worker" && action.value?.[0] ? "Points to worker " + action.value[0] + "."
        : "This address has a different routing action.";
      return { status: "conflict", detail } as const;
    }
    const ruleId = rule.tag ?? rule.id;
    // The catch-all endpoint shares the same path prefix as individual rules.
    if (!validId(ruleId) || ruleId.toLowerCase() === "catch_all") throw new ProviderError(502);
    return { method: "PUT", path: path + "/" + ruleId } as const;
  }
  return { method: "POST", path } as const;
}

async function ensureRule(
  request: CloudflareClient, plan: { path: string; method: "POST" | "PUT" }, address: string, worker: string,
): Promise<InboxSetupSteps["rule"]> {
  const { result } = await request<Rule>(plan.path, {
    name: "Mailroom: " + address, enabled: true,
    matchers: [{ type: "literal", field: "to", value: address }],
    actions: [{ type: "worker", value: [worker] }],
  }, plan.method);
  if (result.enabled === false || (plan.method === "PUT" && result.enabled !== true)) throw new ProviderError(502);
  return plan.method === "PUT"
    ? { status: "replaced", detail: "Replaced existing rule and routed this address to " + worker + "." }
    : { status: "created", detail: "Routed this address to " + worker + "." };
}

async function ensureSending(
  request: CloudflareClient, path: string, domain: string,
): Promise<InboxSetupSteps["sending"]> {
  try {
    const sender = await findSender(request, path, domain) ?? (await request<Sender>(path, { name: domain })).result;
    const senderId = sender.id ?? sender.tag;
    if (!validId(senderId)) throw new ProviderError(502);
    const dns = path + "/" + senderId + "/dns";
    const current = await request<{ status: string }>(dns + "/status");
    const { result } = current.result.status === "ready"
      ? current
      : await request<{ status?: string }>(dns, null);
    if (!sender.enabled) {
      return { status: "manual_action_required", detail: "Enable this domain in Cloudflare Email Sending." };
    }
    if (result.status === "ready") {
      return { status: "ready", detail: "Sending is enabled and DNS is verified." };
    }
    if (result.status === "misconfigured") {
      return { status: "manual_action_required", detail: "Resolve conflicting DNS records in Cloudflare Email Sending." };
    }
    return { status: "enabled_pending_dns", detail: "DNS changes are pending. Wait for verification before sending." };
  } catch (error) {
    if (error instanceof ProviderError && [400, 403, 409, 422].includes(error.status)) {
      return { status: "manual_action_required", detail: "Check domain permissions and DNS in Cloudflare Email Sending." };
    }
    return { status: "failed", detail: "Couldn’t verify sending. Check Email Sending in Cloudflare before you send." };
  }
}

async function register(db: D1Database, domain: string, address: string) {
  type Row = Domain | (Omit<Mailbox, "has_received"> & { has_received: number });
  const [, , domains, mailboxes] = await db.batch<Row>([
    db.prepare(
      `INSERT INTO domains (name, status, activated_at) VALUES (?, 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(name) DO UPDATE SET status = 'active',
         activated_at = COALESCE(domains.activated_at, excluded.activated_at)`,
    ).bind(domain),
    db.prepare(
      `INSERT INTO mailboxes (address, domain_id) VALUES (?, (SELECT id FROM domains WHERE name = ?))
       ON CONFLICT(address) DO UPDATE SET domain_id = excluded.domain_id`,
    ).bind(address, domain),
    db.prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM mailboxes WHERE domain_id = d.id) AS inbox_count
       FROM domains d WHERE d.name = ?`,
    ).bind(domain),
    db.prepare(
      `SELECT m.*,
        (SELECT COUNT(*) FROM threads t
         WHERE t.mailbox_id = m.id AND t.is_read = 0 AND t.status != 'archived') AS unread_count,
        EXISTS (SELECT 1 FROM threads t JOIN messages msg ON msg.thread_id = t.id
         WHERE t.mailbox_id = m.id AND msg.direction = 'inbound') AS has_received
       FROM mailboxes m WHERE m.address = ?`,
    ).bind(address),
  ]);
  const mailbox = mailboxes.results[0] as Omit<Mailbox, "has_received"> & { has_received: number };
  return {
    domain: domains.results[0] as Domain,
    mailbox: { ...mailbox, has_received: mailbox.has_received === 1 },
  };
}

export async function setupInbox(
  request: CloudflareClient, db: D1Database, input: InboxSetupInput, worker: string,
) {
  const { domain, local_part } = input;
  const address = local_part + "@" + domain;
  const skipped = { status: "skipped", detail: "Not attempted." } as const;
  const steps: InboxSetupSteps = { routing: skipped, rule: skipped, sending: skipped, registration: skipped };
  const fail = (step: keyof InboxSetupSteps, error: string, status: 400 | 403 | 502) => {
    steps[step] = { status: "failed", detail: error };
    return { status, body: { steps, error } };
  };
  let stage: "routing" | "rule" | "registration" = "routing";
  try {
    let zoneId = input.zone_id;
    if (!zoneId) {
      const { result } = await request<Zone[]>("/zones?name=" + domain + "&status=active");
      zoneId = result.find((z) => z.name.toLowerCase() === domain && (!z.status || z.status === "active"))?.id;
      if (!validId(zoneId)) return fail("routing", "Choose an active zone in this account.", 400);
    }
    const path = "/zones/" + zoneId + "/email";
    const { result } = await request<Routing>(path + "/routing");
    if (result.name && result.name.toLowerCase() !== domain) {
      return fail("routing", "This zone does not match the domain.", 400);
    }
    if (result.enabled) {
      steps.routing = { status: "already_enabled", detail: "Incoming mail is already enabled." };
    }
    stage = "rule";
    const plan = await planRule(request, path + "/routing/rules", address, worker, input.replace_existing_rule);
    if (plan.status === "conflict") {
      steps.rule = plan;
      return { status: 409 as const, body: { error: plan.detail, steps } };
    }
    if (!result.enabled) {
      stage = "routing";
      const dnsBody = result.name && result.name.toLowerCase() !== domain ? { name: domain } : null;
      const enabled = await request<Routing>(path + "/routing/dns", dnsBody);
      if (enabled.result.enabled !== true) {
        throw new ProviderError(502, "api", null, null, "Email Routing remained disabled after enable request");
      }
      steps.routing = { status: "enabled", detail: "Added the required mail DNS records." };
    }
    stage = "rule";
    steps.rule = plan.status === "already_configured" ? plan : await ensureRule(request, plan, address, worker);
    steps.sending = await ensureSending(request, path + "/sending/subdomains", domain);
    stage = "registration";
    const records = await register(db, domain, address);
    steps.registration = { status: "registered", detail: address + " is in your inbox list." };
    return { status: 200 as const, body: { ...records, steps } };
  } catch (error) {
    const provider = error instanceof ProviderError ? error : null;
    console.error("cloudflare_setup_inbox_failed", {
      stage,
      status: provider?.status ?? null,
      cf_code: provider?.cfCode ?? null,
      cf_message: provider?.cfMessage ?? null,
      err_name: error instanceof Error ? error.name : typeof error,
    });
    if (provider?.status === 401) throw error;

    const code = provider?.cfCode;
    const diagnostic = provider ? `HTTP ${provider.status}` + (code != null ? `, code ${code}` : "") : "";
    if (provider?.status === 403 || code === 10000 || code === 9109) {
      return fail(stage,
        "Insufficient permissions. Check that the Cloudflare OAuth client allows DNS Write and Zone Settings Write, " +
        `then disconnect and reconnect Cloudflare. (${diagnostic})`, 403);
    }
    if (stage === "routing" && code === 2008) {
      return fail(stage,
        `Conflicting non-Cloudflare MX records. Review and remove them in Cloudflare DNS before retrying. (${diagnostic})`, 502);
    }
    const detail = {
      routing: "Couldn’t enable Email Routing. Check the zone and its MX records.",
      rule: "Couldn’t confirm the exact routing rule. Check your Email Routing permissions.",
      registration: "Couldn’t save this inbox. Try again to finish registration.",
    };
    const message = provider?.cfMessage ? ": " + provider.cfMessage : "";
    return fail(stage, detail[stage] + (diagnostic ? ` (${diagnostic}${message})` : ""), 502);
  }
}
