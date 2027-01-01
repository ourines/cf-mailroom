import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_TOTAL_BYTES } from "../src/shared/email-limits.ts";
import { sendEmail } from "../src/worker/email/send.ts";

// Exercise the actual production route order. Only the WorkerEntrypoint-based
// MCP wrapper needs a stand-in outside workerd.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../mcp/index.ts") {
      return { shortCircuit: true, url: "data:text/javascript,export const withMcp = app => app.fetch" };
    }
    if (specifier.startsWith(".") && context.parentURL?.includes("/src/")) {
      for (const suffix of [".ts", "/index.ts"]) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (existsSync(url)) return next(url.href, context);
      }
    }
    return next(specifier, context);
  },
});
const { default: worker } = await import("../src/worker/index.ts");
hooks.deregister();

const origin = "https://app.example.com";
const issuer = "https://test.cloudflareaccess.com";
const audience = "test-audience";
const signing = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(signing.publicKey), alg: "RS256", kid: "test" };
const jwt = await new SignJWT({ type: "app", email: "owner@example.com" })
  .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(issuer).setAudience(audience)
  .setSubject("owner").setExpirationTime("10m").sign(signing.privateKey);
const base = { from: "notify@example.com", to: "user@example.net", subject: "Receipt", text: "Thanks" };
const keys = "/api/api-keys";
const reserved = [
  "From", "To", "cc", "BCC", "Subject", "Reply-To", "Date", "Message-ID", "MIME-Version",
  "Content-Type", "Content-Transfer-Encoding", "DKIM-Signature", "Received", "Return-Path",
  "Authentication-Results", "In-Reply-To", "References", "Auto-Submitted", "X-Mailroom-Attempt",
];

function fixture(t) {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const file of readdirSync("migrations").filter(f => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync("migrations/" + file, "utf8"));
  }
  db.exec(`INSERT INTO domains (name, status) VALUES
    ('example.com', 'active'), ('other.example', 'active'), ('pending.example', 'pending')`);
  const sent = [];
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async run() { return { meta: { changes: db.prepare(sql).run(...args).changes } }; },
    };
  }
  const env = {
    WEB_ACCESS_TEAM_DOMAIN: issuer, WEB_ACCESS_AUD: audience, DB: { prepare: statement },
    EMAIL: { async send(mail) { sent.push(mail); return { messageId: "message@example.com" }; } },
  };
  function request(path, method, headers = {}, body, ctx) {
    return worker.fetch(new Request(origin + path, {
      method, headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }), env, ctx);
  }
  const admin = (method = "GET", path = keys, body) =>
    request(path, method, { Origin: origin, "Cf-Access-Jwt-Assertion": jwt }, body);
  async function create(options = {}) {
    const response = await admin("POST", keys, { name: "Checkout", ...options });
    assert.equal(response.status, 201);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  }
  const send = (key, overrides = {}, headers = {}, path = "/emails", ctx) =>
    request(path, "POST", { Authorization: "Bearer " + key, ...headers }, { ...base, ...overrides }, ctx);
  const budget = () => db.prepare("SELECT coalesce(sum(send_count), 0) AS n FROM mcp_send_budget").get().n;
  const logs = () => db.prepare("SELECT * FROM api_email_logs").all();
  return { env, db, sent, request, admin, create, send, budget, logs };
}

async function expectError(response, statusCode, name = "validation_error", message) {
  assert.equal(response.status, statusCode);
  const data = await response.json();
  assert.ok(typeof data.message === "string" && data.message.length);
  assert.deepEqual(data, { statusCode, name, message: message ?? data.message });
}

test("sendEmail keeps trusted thread headers, supports HTML and blocks custom header injection", async () => {
  const sent = [];
  const env = { EMAIL: { async send(mail) { sent.push(mail); return { messageId: "m" }; } } };
  const mail = { from: { address: base.from }, to: [base.to], subject: "Receipt", html: "<b>Hi</b>" };
  await sendEmail(env, { ...mail, replyTo: "reply@example.com", headers: { "X-Order": "1" } });
  assert.equal(sent[0].html, mail.html);
  assert.equal(sent[0].replyTo, "reply@example.com");
  assert.deepEqual(sent[0].headers, { "X-Order": "1" });
  await sendEmail(env, { ...mail, html: undefined, text: "Hi", inReplyTo: "<m>", references: ["<a>", "<m>"],
    autoSubmitted: "auto-replied", attemptId: "abc" });
  assert.deepEqual(sent[1].headers, { "In-Reply-To": "<m>", References: "<a> <m>",
    "Auto-Submitted": "auto-replied", "X-Mailroom-Attempt": "abc" });
  for (const name of [...reserved, "X-Bad\nName", "X-Bad\r", "X-Bad:", "Bad Name"]) {
    await assert.rejects(sendEmail(env, { ...mail, headers: { [name]: "x" } }));
  }
  await assert.rejects(sendEmail(env, { ...mail, headers: { "X-Test": "bad\r\nBcc: x" } }));
  await assert.rejects(sendEmail(env, { ...mail, html: undefined }));
  assert.equal(sent.length, 2);
});

test("only exact send POSTs bypass Access and same-origin checks", async t => {
  const { request, create, send } = fixture(t);
  for (const path of ["/emails", "/api/v1/emails"]) {
    await expectError(await request(path, "POST"), 401, "missing_api_key",
      "Missing API key in the authorization header.");
  }
  for (const [path, method] of [[keys, "GET"], [keys + "/logs", "GET"], [keys, "POST"],
    [keys + "/id", "DELETE"], ["/api/domains", "GET"], ["/api/v1/emails", "GET"],
    ["/api/v1/emails/", "POST"], ["/api/v1/emails/other", "POST"]]) {
    const response = await request(path, method);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "access_missing");
  }
  for (const [path, method] of [[keys, "POST"], [keys + "/id", "DELETE"], ["/api/domains", "POST"]]) {
    const response = await request(path, method, { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://other.example" });
    assert.equal(response.status, 403);
  }
  const { key } = await create();
  assert.equal((await send(key, {}, { Origin: "https://other.example" }, "/api/v1/emails")).status, 200);
});

test("keys are generated once, hashed at rest, scoped, touched via waitUntil and revoked", async t => {
  const { db, admin, create, request, send } = fixture(t);
  for (const options of [{ name: " " }, { name: "a".repeat(101) }, { daily_limit: 0 },
    { daily_limit: 10001 }, { daily_limit: 1.5 }, { daily_limit: "3" }, { allowed_domains: "example.com" },
    { allowed_domains: ["bad domain"] }, { allowed_domains: [null] }]) {
    assert.equal((await admin("POST", keys, { name: "x", ...options })).status, 400);
  }
  const { key, ...metadata } = await create({ name: "  Order  ", allowed_domains: [" Example.COM ", "example.com"] });
  assert.ok(/^mr_live_[A-Za-z0-9_-]{43}$/.test(key));
  assert.ok(metadata.key_prefix === key.slice(0, 16));
  assert.equal(metadata.name, "Order");
  assert.deepEqual(metadata.allowed_domains, ["example.com"]);
  assert.equal(metadata.daily_limit, 100);
  assert.equal(metadata.last_used_at, null);
  assert.ok(!("key_hash" in metadata));
  const row = db.prepare("SELECT * FROM api_keys").get();
  assert.ok(row.key_hash === createHash("sha256").update(key).digest("hex"));
  assert.ok(!JSON.stringify(row).includes(key));
  const listed = await (await admin()).json();
  assert.ok(!JSON.stringify(listed).includes(key) && !JSON.stringify(listed).includes("key_hash"));
  assert.deepEqual(listed, [metadata]);
  for (const authorization of ["Basic invalid", "Bearer invalid", "Bearer " + key + " extra"]) {
    await expectError(await request("/emails", "POST", { authorization }, base), 401, "invalid_api_key",
      "API key is invalid or revoked.");
  }
  const tasks = [];
  assert.equal((await send(key, {}, {}, "/emails", { waitUntil: promise => tasks.push(promise) })).status, 200);
  assert.equal(tasks.length, 1);
  await Promise.all(tasks);
  assert.ok((await (await admin()).json())[0].last_used_at);
  for (let i = 0; i < 2; i++) assert.ok((await admin("DELETE", keys + "/" + metadata.id)).ok);
  assert.ok((await (await admin()).json())[0].revoked_at);
  await expectError(await send(key), 401, "invalid_api_key", "API key is invalid or revoked.");
  assert.equal((await admin("DELETE", keys + "/unknown")).status, 404);
});

test("sender requires an active, permitted domain even without a mailbox", async t => {
  const { create, send, sent, budget } = fixture(t);
  const scoped = await create({ allowed_domains: ["example.com"] });
  for (const domain of ["other.example", "pending.example", "unknown.example"]) {
    await expectError(await send(scoped.key, { from: "user@" + domain }), 403);
  }
  for (const domains of [null, []]) {
    const unrestricted = await create({ allowed_domains: domains });
    assert.equal(unrestricted.allowed_domains, null);
    await expectError(await send(unrestricted.key, { from: "user@pending.example" }), 403);
    await expectError(await send(unrestricted.key, { from: "user@unknown.example" }), 403);
    assert.equal((await send(unrestricted.key, { from: "User@OTHER.example" })).status, 200);
  }
  assert.equal(sent[0].from, "user@other.example");
  assert.equal(budget(), 2);
});

test("HTML, reply aliases, attachments and metadata stay isolated from support mail", async t => {
  const { create, send, sent, db, logs } = fixture(t);
  const { key } = await create();
  const to = [base.to, "another@example.com"];
  const headers = { "X-Order": "101" };
  const reply = ["help@example.com", "billing@example.com"];
  const html = "<b>Paid</b>";
  const response = await send(key, { from: "Store <Notify@EXAMPLE.com>", to, reply_to: reply,
    text: undefined, html, headers, attachments: [{ filename: "doc.bin", content: "AP8=", content_type: "application/octet-stream" }] });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(sent[0].from, { name: "Store", email: base.from });
  assert.deepEqual(sent[0].to, to);
  assert.equal(sent[0].html, html);
  assert.equal(sent[0].text, undefined);
  assert.deepEqual(sent[0].headers, headers);
  assert.equal(sent[0].replyTo, reply.join(", "));
  assert.deepEqual(sent[0].attachments, [{ filename: "doc.bin", type: "application/octet-stream",
    content: new Uint8Array([0, 255]), disposition: "attachment" }]);
  const [log] = logs();
  assert.equal(log.id, id);
  assert.equal(log.status, "sent");
  assert.equal(log.message_id, "<message@example.com>");
  assert.equal(log.from_name, "Store");
  assert.deepEqual(JSON.parse(log.to_addresses), to);
  assert.equal((await send(key, { html, replyTo: reply[0] })).status, 200);
  assert.deepEqual(sent[1].to, [base.to]);
  assert.equal(sent[1].replyTo, reply[0]);
  assert.equal(sent[1].text, base.text);
  assert.equal(sent[1].html, html);
  for (const table of ["threads", "messages", "attachments"]) {
    assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, 0);
  }
});

test("unsupported delivery fields fail explicitly before sending, reserving or charging quota", async t => {
  const { create, send, sent, budget, logs } = fixture(t);
  const { key } = await create();
  const cases = [
    ["cc", "copy@example.net"],
    ["bcc", ["hidden@example.net"]],
    ["scheduled_at", "2030-01-01T00:00:00Z"],
    ["scheduledAt", "2030-01-01T00:00:00Z"],
    ["template", { id: "receipt" }],
    ["cc", []],
    ["bcc", ""],
    ["scheduledAt", false],
    ["scheduled_at", 0],
  ];
  for (const path of ["/emails", "/api/v1/emails"]) {
    for (const [field, value] of cases) {
      const response = await send(key, { [field]: value }, { "Idempotency-Key": "unsupported" }, path);
      await expectError(response, 422, "validation_error", `The ${field} field is not supported yet.`);
    }
  }
  assert.equal(sent.length, 0);
  assert.equal(budget(), 0);
  assert.deepEqual(logs(), []);
});

test("omitted and null unsupported delivery fields allow a normal send", async t => {
  const { create, send, sent } = fixture(t);
  const { key } = await create();
  const response = await send(key, { cc: null, bcc: null, scheduled_at: null, scheduledAt: null, template: null });
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
});

test("invalid messages and attachment count, per-file and aggregate overflow never charge budget", async t => {
  const { create, send, request, sent, budget } = fixture(t);
  const { key } = await create();
  await expectError(await request("/emails", "POST", { Authorization: "Bearer " + key }, "{"), 400);
  const file = { filename: "a", content: "YQ==" };
  const large = Buffer.alloc(MAX_ATTACHMENT_TOTAL_BYTES).toString("base64");
  for (const bad of [
    { from: "bad" }, { from: "a\nBcc: b <a@example.com>" }, { from: "a@example.com\r" },
    { to: [] }, { to: "bad" }, { to: [base.to, null] }, { to: Array(11).fill(base.to) },
    { subject: "" }, { subject: "\rHello" }, { subject: "Hi\n" }, { subject: 4 },
    { text: undefined }, { text: " ", html: " " }, { html: 12 }, { reply_to: [] }, { replyTo: "bad" },
    { reply_to: ["a@example.com", "bad"] }, { headers: [] }, { headers: { "X-Foo": 3 } },
    { headers: { "X-Order": "a\nb" } }, { headers: { "X-Bad\r": "x" } },
    ...reserved.map(name => ({ headers: { [name]: "spoof" } })),
    { attachments: null }, { attachments: [{ content: "YQ==" }] }, { attachments: [{ ...file, content: "!?" }] },
    { attachments: [{ ...file, content: "" }] }, { attachments: Array(MAX_ATTACHMENTS_PER_MESSAGE + 1).fill(file) },
    { attachments: [{ ...file, content: large + "YQ==" }] }, { attachments: [{ ...file, content: large }, file] },
  ]) await expectError(await send(key, bad), 422);
  for (const value of [" ", "a".repeat(257)]) {
    await expectError(await send(key, {}, { "Idempotency-Key": value }), 422);
  }
  assert.equal(budget(), 0);
  assert.equal(sent.length, 0);
  assert.equal((await send(key, { to: Array(10).fill(base.to), attachments: [{ ...file, content: large }] })).status, 200);
});

test("in-flight duplicates cannot spend budget, completed sends replay across paths and keys are isolated", async t => {
  const { create, send, budget, env, sent, logs } = fixture(t);
  const { key } = await create({ daily_limit: 1 });
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const deliver = env.EMAIL.send;
  env.EMAIL.send = async mail => { entered.resolve(); await finish.promise; return deliver(mail); };
  const headers = { "Idempotency-Key": " invoice " };
  const first = send(key, {}, headers);
  await Promise.race([entered.promise, first.then(() => assert.fail("send did not reach the binding"))]);
  await expectError(await send(key, {}, headers), 409, "concurrent_idempotent_requests");
  finish.resolve();
  const result = await (await first).json();
  const retry = await send(key, {}, { "Idempotency-Key": "invoice" }, "/api/v1/emails");
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), result);
  assert.equal(sent.length, 1);
  assert.equal(budget(), 1);
  const other = await create();
  assert.notDeepEqual(await (await send(other.key, {}, headers)).json(), result);
  assert.equal(sent.length, 2);
  assert.equal(logs().length, 2);
});

test("daily budget is atomic and rate-limited attempts leave no reservation", async t => {
  const { create, send, db, sent, logs } = fixture(t);
  const { key, id } = await create({ daily_limit: 1 });
  const responses = await Promise.all(["a", "b", "c"].map(value => send(key, {}, { "Idempotency-Key": value })));
  assert.equal(responses.filter(res => res.status === 200).length, 1);
  for (const res of responses.filter(res => !res.ok)) {
    await expectError(res, 429, "rate_limit_exceeded", "Daily send limit exceeded for this API key.");
  }
  assert.equal(db.prepare("SELECT send_count FROM mcp_send_budget WHERE actor_id = ?").get("api_key:" + id).send_count, 1);
  assert.equal(sent.length, 1);
  assert.equal(logs().length, 1);
});

test("a budget storage outage releases the reservation before any send", async t => {
  const { create, send, db, logs, sent } = fixture(t);
  const { key } = await create();
  const headers = { "Idempotency-Key": "retry" };
  db.exec("CREATE TRIGGER deny_budget BEFORE INSERT ON mcp_send_budget BEGIN SELECT RAISE(ABORT, 'offline'); END");
  await expectError(await send(key, {}, headers), 500, "internal_server_error");
  assert.equal(sent.length, 0);
  assert.equal(logs().length, 0);
  db.exec("DROP TRIGGER deny_budget");
  assert.equal((await send(key, {}, headers)).status, 200);
  assert.equal(sent.length, 1);
});

test("an unconfirmed provider acceptance cannot be resent after a log write failure", async t => {
  const { create, send, db, admin, budget, sent } = fixture(t);
  const { key } = await create();
  const headers = { "Idempotency-Key": "uncertain" };
  db.exec("CREATE TRIGGER deny_log BEFORE UPDATE ON api_email_logs BEGIN SELECT RAISE(ABORT, 'offline'); END");
  await expectError(await send(key, {}, headers), 500, "internal_server_error");
  db.exec("DROP TRIGGER deny_log");
  await expectError(await send(key, {}, headers), 409, "concurrent_idempotent_requests");
  assert.equal(sent.length, 1);
  assert.equal(budget(), 1);
  assert.deepEqual(await (await admin("GET", keys + "/logs")).json(), []);
});

test("provider failure logs a safe error, allows retry, and never touches the inbox", async t => {
  const { create, send, env, db, logs } = fixture(t);
  const { key } = await create();
  const deliver = env.EMAIL.send;
  env.EMAIL.send = async () => { throw new Error("sensitive provider details"); };
  const headers = { "Idempotency-Key": "order" };
  const failure = await send(key, {}, headers);
  assert.equal(failure.status, 502);
  const error = await failure.json();
  assert.equal(error.statusCode, 502);
  assert.ok(error.name && error.message);
  assert.equal(logs()[0].status, "failed");
  assert.ok(logs()[0].error);
  assert.ok(!JSON.stringify([logs(), error]).includes("sensitive provider details"));
  env.EMAIL.send = deliver;
  assert.equal((await send(key, {}, headers)).status, 200);
  assert.equal(logs().length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("logs are newest-first, capped at 50 and filterable per key", async t => {
  const { create, admin, db } = fixture(t);
  const a = await create(), b = await create();
  for (let i = 0; i < 55; i++) {
    db.prepare(`INSERT INTO api_email_logs (id, api_key_id, from_address, to_addresses, subject, status, created_at)
      VALUES (?, ?, ?, ?, 'Example', 'sent', ?)`).run(String(i), i % 2 ? a.id : b.id, base.from,
        JSON.stringify([base.to]), new Date(i * 1000).toISOString());
  }
  for (const suffix of ["", "?limit=999"]) {
    const rows = await (await admin("GET", keys + "/logs" + suffix)).json();
    assert.equal(rows.length, 50);
    assert.equal(rows[0].id, "54");
    assert.deepEqual(rows[0].to_addresses, [base.to]);
    assert.ok(!JSON.stringify(rows).includes("key_hash"));
  }
  const filtered = await (await admin("GET", keys + "/logs?limit=2&api_key_id=" + a.id)).json();
  assert.deepEqual(filtered.map(row => row.id), ["53", "51"]);
});
