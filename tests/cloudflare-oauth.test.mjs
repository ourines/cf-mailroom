import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { requireSameOrigin } from "../src/worker/api/csrf.ts";
import { apiClient, ProviderError, scopes as requestedScopes } from "../src/worker/api/cloudflare-client.ts";
import { createCloudflareApi } from "../src/worker/api/cloudflare.ts";

const origin = "https://example.com";
const base = origin + "/api/cloudflare";
const oauth = "https://dash.cloudflare.com/oauth2/";
const rest = "https://api.cloudflare.com/client/v4";
const key = "cf_oauth_connection";
const scopes = "offline_access user-details.read zone.read zone-settings.read zone-settings.write dns.read dns.write email-routing-rule.read email-routing-rule.write email-sending.read email-sending.write";
const connection = {
  access_token: "access-placeholder",
  refresh_token: "refresh-placeholder",
  expires_at: Date.now() + 3600_000,
  scope: scopes,
  connected_at: new Date().toISOString(),
  user_id: "user", user_email: "user@example.com", account_name: null,
};
const ok = (result, result_info) => Response.json({ success: true, result, result_info });
const fail = (status) => Response.json({ success: false, errors: [{ message: "access-placeholder" }] }, { status });
const privateData = /access_token|refresh_token|client_secret|(?:secret|refresh|access)-placeholder/;

test("authorization requests both DNS scopes and documents the same grants", () => {
  assert.ok(requestedScopes.includes("dns.read"));
  assert.ok(requestedScopes.includes("dns.write"));
  assert.ok(readFileSync("docs/deployment.md", "utf8").includes(requestedScopes.join(" ")));
});

test("API failures keep only the first safe provider diagnostic", async () => {
  const longMessage = "Service unavailable. ".repeat(12);
  for (const [status, first, code, message] of [
    [403, { code: 10000, message: " \tPermission\n  denied\u0000 " }, 10000, "Permission denied"],
    [200, { code: 2008, message: "  MX conflict " }, 2008, "MX conflict"],
    [500, { code: 12.5, message: longMessage }, null, longMessage.slice(0, 160)],
    [200, { code: "9109", message: {} }, null, null],
    [400, null, null, null],
  ]) {
    const request = apiClient(async () => Response.json({
      success: false, errors: [first, { code: 9109, message: "Ignored" }],
    }, { status }), connection.access_token);
    await assert.rejects(request("/zones"), {
      name: "ProviderError", stage: "api", status: status === 200 ? 502 : status,
      cfCode: code, cfMessage: message,
    });
  }
  const missingResult = apiClient(async () => Response.json({
    success: true, result: null, errors: [{ code: 10, message: "No result" }],
  }), connection.access_token);
  await assert.rejects(missingResult("/zones"), { status: 502, cfCode: 10, cfMessage: "No result" });
  const invalid = apiClient(async () => new Response("not JSON", { status: 403 }), connection.access_token);
  await assert.rejects(invalid("/zones"), { status: 403, cfCode: null, cfMessage: null });
  const error = new ProviderError(502);
  assert.equal(error.cfCode, null);
  assert.equal(error.cfMessage, null);
});

test("API diagnostics drop credentials, headers and URLs before truncation", async () => {
  for (const message of [
    "Invalid " + connection.access_token, "Authorization: Bearer sample", "X-Auth-Key: sample",
    "Cookie: session=sample", "access_token=sample", "client_secret: sample",
    "Check https://user:sample@example.com/?key=sample", "Bearer " + "a".repeat(200),
    "Invalid " + "a".repeat(40), "refresh\u0000_token=sample", "X-Custom-Header: sample",
    "Basic dXNlcjpzYW1wbGU", "Referer: sample", "session_id: sample", "Author\u0000ization: sample",
  ]) {
    const request = apiClient(async () => Response.json({
      success: false, errors: [{ code: 99, message }],
    }, { status: 400 }), connection.access_token);
    await assert.rejects(request("/zones"), { cfCode: 99, cfMessage: null });
  }
});

function fixture(handler = () => fail(500)) {
  const data = new Map();
  const writes = [];
  const calls = [];
  const env = {
    CLOUDFLARE_OAUTH_CLIENT_ID: "client",
    CLOUDFLARE_OAUTH_CLIENT_SECRET: "secret-placeholder",
    OAUTH_KV: {
      async get(k, type) {
        assert.equal(type, "json");
        return data.get(k) ?? null;
      },
      async put(k, value, options) {
        data.set(k, JSON.parse(value));
        writes.push({ k, options });
      },
      async delete(k) { data.delete(k); },
    },
  };
  const app = new Hono();
  app.use("*", requireSameOrigin);
  app.route("/api/cloudflare", createCloudflareApi(async (url, init) => {
    if (init.redirect === "error") throw new TypeError('Invalid redirect value. Use "follow" or "manual".');
    assert.equal(init.redirect, "manual");
    if (url.startsWith(oauth)) assert.equal(typeof init.body, "string");
    const req = new Request(url, init);
    calls.push(req);
    return handler(req);
  }));
  const get = (path, headers) => app.request(base + path, { headers }, env);
  const post = (path, body, from = origin) => app.request(base + path, {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, env);
  return { env, data, writes, calls, app, get, post };
}

async function begin(f, returnTo = "") {
  const res = await f.get("/oauth/start?return_to=" + encodeURIComponent(returnTo));
  assert.equal(res.status, 302);
  const url = new URL(res.headers.get("location"));
  const state = url.searchParams.get("state");
  const cookie = res.headers.get("set-cookie").split(";")[0];
  return {
    url, state, cookie,
    callback: (params = "code=one") => f.get("/oauth/callback?state=" + state + "&" + params, { cookie }),
  };
}

test("missing either credential keeps the manual flow available and writes nothing", async () => {
  for (const name of ["CLOUDFLARE_OAUTH_CLIENT_ID", "CLOUDFLARE_OAUTH_CLIENT_SECRET"]) {
    const f = fixture();
    delete f.env[name];
    assert.deepEqual(await (await f.get("/status")).json(), {
      configured: false, connected: false, user_email: null, connected_at: null,
      scopes: [], worker_name: "mailroom",
    });
    assert.equal((await f.get("/oauth/start")).status, 503);
    assert.equal(f.writes.length, 0);
  }
});

test("start enforces transport, same origin, 32-byte state, TTL and S256", async () => {
  const f = fixture();
  for (const headers of [{ Origin: "https://other.example.com" }, { "Sec-Fetch-Site": "cross-site" }]) {
    assert.equal((await f.get("/oauth/start", headers)).status, 403);
  }
  const start = (host) => f.app.request("http://" + host + "/api/cloudflare/oauth/start", {}, f.env);
  assert.equal((await start("localhost.example.com")).status, 403);
  assert.equal(f.writes.length, 0);
  for (const host of ["localhost:5173", "127.0.0.1"]) assert.equal((await start(host)).status, 302);
  const { url, state } = await begin(f);
  assert.equal(url.origin + url.pathname, oauth + "auth");
  assert.match(state, /^[\w-]{43}$/);
  assert.deepEqual(f.writes.at(-1), { k: "cf_oauth_state:" + state, options: { expirationTtl: 600 } });
  const saved = f.data.get("cf_oauth_state:" + state);
  assert.match(saved.code_verifier, /^[\w-]{43,128}$/);
  assert.notEqual(saved.code_verifier, state);
  assert.ok(saved.created_at <= Date.now());
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: "client", response_type: "code", scope: scopes, state,
    redirect_uri: base + "/oauth/callback", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(saved.code_verifier).digest("base64url"),
  });
});

test("callback consumes browser-bound state before token exchange, and exposes only public fields", async () => {
  let consumed;
  const f = fixture((req) => {
    consumed = !f.data.has("cf_oauth_state:" + state);
    return req.url === oauth + "token"
      ? Response.json({ access_token: connection.access_token, refresh_token: connection.refresh_token, expires_in: 3600, scope: scopes })
      : ok({ id: "user", email: connection.user_email });
  });
  f.env.CLOUDFLARE_OAUTH_CLIENT_ID = " client ";
  f.env.CLOUDFLARE_OAUTH_CLIENT_SECRET = " " + f.env.CLOUDFLARE_OAUTH_CLIENT_SECRET + "\n";
  const { url, state, callback } = await begin(f, "/settings/general?from=setup");
  assert.equal(url.searchParams.get("client_id"), "client");
  const saved = f.data.get("cf_oauth_state:" + state);
  const res = await callback();
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/settings/general?from=setup&cf_oauth=connected");
  assert.equal(consumed, true);
  const [token, user] = f.calls;
  assert.equal(token.url, oauth + "token");
  assert.equal(token.method, "POST");
  assert.equal(token.headers.get("accept"), "application/json");
  assert.equal(token.headers.get("user-agent"), "cf-mailroom/1.0");
  assert.match(token.headers.get("content-type"), /^application\/x-www-form-urlencoded/);
  assert.equal(token.headers.get("authorization"), "Basic " + btoa("client:secret-placeholder"));
  assert.deepEqual(Object.fromEntries(await token.formData()), {
    grant_type: "authorization_code", code: "one", redirect_uri: base + "/oauth/callback",
    code_verifier: saved.code_verifier,
  });
  assert.equal(user.url, rest + "/user");
  assert.equal(user.headers.get("authorization"), "Bearer " + connection.access_token);
  const stored = f.data.get(key);
  assert.equal(stored.user_id, "user");
  assert.equal(stored.refresh_token, connection.refresh_token);
  assert.ok(stored.expires_at > Date.now());
  const status = await (await f.get("/status")).json();
  assert.deepEqual(status, {
    configured: true, connected: true, scopes: scopes.split(" "), worker_name: "mailroom",
    user_email: connection.user_email, connected_at: stored.connected_at,
  });
  assert.doesNotMatch(JSON.stringify([status, ...res.headers]), privateData);
  assert.equal((await callback()).headers.get("location"), "/?settings=domains&cf_oauth=error&cf_reason=invalid_state");
  assert.equal(f.calls.length, 2);
});

test("rejects forged, expired, cancelled and missing-code callbacks without reflecting errors", async () => {
  const f = fixture();
  const forged = await begin(f, "/settings/general");
  const expired = await begin(f, "/settings/general");
  f.data.get("cf_oauth_state:" + expired.state).created_at -= 601_000;
  const cancelled = await begin(f);
  const missing = await begin(f);
  for (const res of [
    await f.get("/oauth/callback?state=" + forged.state + "&code=one"),
    await f.get("/oauth/callback?state=invalid&code=one", { cookie: forged.cookie }),
    await expired.callback(), await cancelled.callback("error=secret-placeholder"), await missing.callback(""),
  ]) {
    assert.match(res.headers.get("location"), /^\/\?settings=domains&cf_oauth=error&cf_reason=/);
    assert.doesNotMatch(res.headers.get("location"), privateData);
  }
  assert.ok(!f.data.has("cf_oauth_state:" + cancelled.state));
  assert.ok(!f.data.has("cf_oauth_state:" + missing.state));
  assert.equal(f.calls.length, 0);
});

test("denial and missing code replace stale OAuth parameters on the saved return path", async () => {
  const f = fixture();
  for (const [params, reason] of [["error=secret-placeholder", "authorization_denied"], ["", "invalid_request"]]) {
    const auth = await begin(f, "/settings/general?cf_reason=old&from=setup&cf_oauth=connected&cf_reason=stale#tab");
    const res = await auth.callback(params);
    assert.equal(res.headers.get("location"), "/settings/general?from=setup&cf_oauth=error&cf_reason=" + reason + "#tab");
    assert.doesNotMatch(res.headers.get("location"), privateData);
  }
  assert.equal(f.calls.length, 0);
});

test("string, missing and null token lifetimes give the expected expiry", async () => {
  for (const expires_in of ["3600", "900", undefined, null]) {
    const f = fixture((req) => req.url === oauth + "token"
      ? Response.json({ access_token: connection.access_token, expires_in })
      : ok({ id: "user" }));
    const auth = await begin(f);
    const before = Date.now();
    assert.equal((await auth.callback()).headers.get("location"), "/?settings=domains&cf_oauth=connected");
    const lifetime = expires_in === "900" ? 900_000 : 3600_000;
    const { expires_at } = f.data.get(key);
    assert.ok(expires_at >= before + lifetime && expires_at <= Date.now() + lifetime);
  }
});

test("invalid token lifetimes fail at the token stage without storing a connection", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  for (const expires_in of [0, -1, "", "NaN", "Infinity", true, [3600]]) {
    const f = fixture(() => Response.json({ access_token: connection.access_token, expires_in }));
    const res = await (await begin(f)).callback();
    assert.match(res.headers.get("location"), /cf_reason=connection_failed/);
    assert.equal(f.data.has(key), false);
    assert.deepEqual(log.mock.calls.at(-1).arguments[1], {
      stage: "token", status: 502, oauth_error: null, err_name: "ProviderError",
    });
  }
});

test("token errors return to settings and log only allowlisted diagnostics", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const cases = [
    ["invalid_grant", "invalid_grant"], ["unknown_error", "other"], ["secret-placeholder", "other"],
    [["invalid_grant"], "other"], [null, null],
  ];
  for (const [index, [error, expected]] of cases.entries()) {
    const f = fixture(() => error === null
      ? new Response("secret-placeholder", { status: 400 })
      : Response.json({
        error, error_description: "secret-placeholder token-placeholder",
        access_token: connection.access_token, refresh_token: connection.refresh_token,
      }, { status: 400 }));
    const auth = await begin(f, "/settings/general");
    const verifier = f.data.get("cf_oauth_state:" + auth.state).code_verifier;
    const res = await auth.callback("code=code-placeholder");
    assert.equal(res.headers.get("location"), "/settings/general?cf_oauth=error&cf_reason=connection_failed");
    assert.equal(f.data.has(key), false);
    assert.deepEqual(log.mock.calls[index].arguments, ["cloudflare_oauth_callback_failed", {
      stage: "token", status: 400, oauth_error: expected, err_name: "ProviderError",
    }]);
    const serialized = JSON.stringify(log.mock.calls.map((call) => call.arguments));
    assert.doesNotMatch(serialized, privateData);
    assert.doesNotMatch(serialized, /error_description|code_verifier|code-placeholder|token-placeholder/);
    assert.ok(!serialized.includes(verifier));
  }
  assert.equal(log.mock.callCount(), cases.length);
});

test("unexpected callback errors expose only the error name and use a safe return path", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const f = fixture(() => { throw new TypeError("secret-placeholder"); });
  const auth = await begin(f, "/settings/general");
  f.data.get("cf_oauth_state:" + auth.state).return_to = "//evil.example.com";
  const res = await auth.callback();
  assert.equal(res.headers.get("location"), "/?settings=domains&cf_oauth=error&cf_reason=connection_failed");
  assert.deepEqual(log.mock.calls[0].arguments, ["cloudflare_oauth_callback_failed", {
    stage: "callback", status: null, oauth_error: null, err_name: "TypeError",
  }]);
});

test("redirects from the token and API endpoints fail without being followed", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const f = fixture(() => Response.redirect("https://other.example.com", 307));
  const res = await (await begin(f)).callback();
  assert.match(res.headers.get("location"), /cf_reason=connection_failed/);
  assert.equal(log.mock.calls[0].arguments[1].status, 307);
  assert.equal(f.data.has(key), false);
  f.data.set(key, connection);
  assert.equal((await f.get("/zones")).status, 502);
  assert.equal(f.calls.length, 2);
});

test("unsafe return paths stay local and profile failure is optional", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const path of ["//evil.example.com", "/\\evil.example.com", "/x/..//evil.example.com", "/\t/evil.example.com", "https://evil.example.com"]) {
    const f = fixture((req) => req.url === oauth + "token"
      ? Response.json({ access_token: connection.access_token, expires_in: 3600 })
      : fail(500));
    const res = await (await begin(f, path)).callback();
    assert.equal(res.headers.get("location"), "/?settings=domains&cf_oauth=connected");
    assert.equal(f.data.get(key).user_email, null);
  }
  const f = fixture(() => fail(400));
  const res = await (await begin(f)).callback();
  assert.match(res.headers.get("location"), /cf_oauth=error/);
  assert.doesNotMatch(res.headers.get("location"), privateData);
  assert.equal(f.data.size, 0);
});

test("no connection and failed refresh return reconnect once without leaking credentials", async () => {
  const f = fixture(() => fail(400));
  const missing = await f.get("/zones");
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: "Cloudflare is not connected", reconnect_required: true });
  f.data.set(key, { ...connection, expires_at: Date.now() - 1 });
  const res = await f.get("/zones");
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.reconnect_required, true);
  assert.doesNotMatch(JSON.stringify(body), privateData);
  assert.equal(f.calls.length, 1);
  assert.equal(f.writes.length, 0);
});

test("refresh rotates once on demand and preserves the previous refresh token when omitted", async () => {
  for (const replacement of [undefined, "rotated"]) {
    const f = fixture((req) => req.url === oauth + "token"
      ? Response.json({ access_token: "new", refresh_token: replacement, expires_in: 3600 })
      : ok([]));
    f.data.set(key, { ...connection, expires_at: Date.now() + 60_000 });
    await f.get("/status");
    assert.equal(f.calls.length, 0);
    assert.equal((await f.get("/zones")).status, 200);
    await f.get("/zones");
    assert.equal(f.writes.length, 1);
    assert.equal(f.data.get(key).refresh_token, replacement ?? connection.refresh_token);
    assert.equal(f.data.get(key).scope, scopes);
    assert.deepEqual(Object.fromEntries(await f.calls[0].formData()), {
      grant_type: "refresh_token", refresh_token: connection.refresh_token,
    });
    assert.equal(f.calls[1].headers.get("authorization"), "Bearer new");
  }
});

test("same-origin writes only, disconnect revokes and clears KV even on provider failure", async () => {
  const f = fixture(() => { throw new Error("secret-placeholder"); });
  f.data.set(key, connection);
  for (const path of ["/disconnect", "/setup-inbox"]) {
    assert.equal((await f.post(path, {}, "https://other.example.com")).status, 403);
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await (await f.post("/disconnect")).json(), { ok: true });
  assert.equal(f.data.size, 0);
  assert.equal(f.calls[0].url, oauth + "revoke");
  assert.equal((await f.calls[0].formData()).get("token"), connection.refresh_token);
  await f.post("/disconnect");
  assert.equal(f.calls.length, 1);
});

test("zones bound pagination and concurrency, isolate failures and match sending by name", async () => {
  let active = 0, peak = 0;
  const f = fixture(async (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/zones")) {
      const page = Number(url.searchParams.get("page"));
      return ok(Array.from({ length: 3 }, (_, i) => ({
        id: "z" + page + i, name: "z" + page + i + ".example.com", status: "active",
      })), { total_pages: 7 });
    }
    peak = Math.max(++active, peak);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    if (url.pathname.includes("/z10/")) return fail(500);
    return url.pathname.endsWith("/routing")
      ? ok({ enabled: true, status: "ready" })
      : ok([{ name: "else.example.com", enabled: true }, { id: "sender", name: "Z11.example.com", enabled: true }]);
  });
  f.data.set(key, connection);
  const res = await f.get("/zones");
  const { zones } = await res.json();
  assert.equal(f.calls[0].url, rest + "/zones?status=active&per_page=50&page=1");
  assert.equal(zones.length, 15);
  assert.ok(peak > 1 && peak <= 5);
  assert.equal(zones[0].routing_status, "unknown");
  assert.equal(zones[0].sending_enabled, "unknown");
  assert.equal(zones[1].routing_enabled, true);
  assert.equal(zones[1].sending_subdomain_id, "sender");
  assert.equal(zones[2].sending_enabled, false);
  assert.equal(f.writes.length, 0);
});

const input = { domain: " Example.COM ", local_part: " Support " };
const workerRule = {
  name: "Mailroom: support@example.com", enabled: true,
  matchers: [{ type: "literal", field: "to", value: "support@example.com" }],
  actions: [{ type: "worker", value: ["mailroom"] }],
};
const route = rest + "/zones/z1/email/routing";
const senders = rest + "/zones/z1/email/sending/subdomains";
const sender = { id: "s1", name: "example.com", enabled: true };
const senderDns = senders + "/s1/dns";

test("setup reports permission, MX and other failures safely at the failing step", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const dns = "POST " + route + "/dns";
  const rules = "POST " + route + "/rules";
  for (const [path, status, code, message, expected, reason] of [
    [dns, 403, 10000, "Authorization: Bearer sample", 403, /HTTP 403, code 10000/],
    [dns, 403, null, null, 403, /HTTP 403/],
    [rules, 400, 9109, "Not permitted", 403, /HTTP 400, code 9109/],
    [dns, 200, 10000, null, 403, /code 10000/],
    [dns, 400, 2008, "MX conflict", 502, /non-Cloudflare.*MX.*Cloudflare DNS.*code 2008/i],
    [rules, 500, 2008, "Try\nagain", 502, /exact routing rule.*HTTP 500, code 2008: Try again/],
    [dns, 200, 99, "Service busy", 502, /enable Email Routing.*HTTP 502, code 99: Service busy/],
    [dns, 502, null, connection.access_token, 502, /enable Email Routing.*\(HTTP 502\)/],
  ]) {
    const f = setupFixture(t, { [path]: () => Response.json({ success: false, errors: [{ code, message }] }, { status }) });
    const res = await f.setup();
    const body = await res.json();
    const stage = path === rules ? "rule" : "routing";
    assert.equal(res.status, expected);
    assert.equal(body.steps[stage].status, "failed");
    assert.equal(body.error, body.steps[stage].detail);
    assert.match(body.error, reason);
    if (expected === 403) {
      assert.match(body.error, /insufficient.*permission/i);
      assert.match(body.error, /disconnect.*reconnect.*Cloudflare/i);
      assert.match(body.error, /OAuth client.*DNS Write.*Zone Settings Write/i);
    }
    const safe = message === connection.access_token || status === 403 ? null : message?.replace("\n", " ") ?? null;
    const args = log.mock.calls.at(-1).arguments;
    assert.deepEqual(args, ["cloudflare_setup_inbox_failed", {
      stage, status: status === 200 ? 502 : status, cf_code: code, cf_message: safe, err_name: "ProviderError",
    }]);
    assert.doesNotMatch(JSON.stringify({ body, args }), privateData);
    assert.doesNotMatch(JSON.stringify({ body, args }), /Authorization|Bearer|sample/);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
  }
});

test("setup logs unconfirmed enablement, unexpected failures and 401 without leaking details", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const disabled = "Email Routing remained disabled after enable request";
  for (const [respond, status, message, name] of [
    [() => ok({ enabled: false }), 502, disabled, "ProviderError"],
    [() => { throw new TypeError("secret-placeholder"); }, null, null, "TypeError"],
    [() => fail(401), 401, null, "ProviderError"],
  ]) {
    const f = setupFixture(t, { ["POST " + route + "/dns"]: respond });
    const res = await f.setup();
    const body = await res.json();
    assert.equal(res.status, status ?? 502);
    if (status === 401) assert.equal(body.reconnect_required, true);
    else assert.match(body.error, /enable Email Routing/);
    if (message) assert.ok(body.error.includes(message));
    assert.deepEqual(log.mock.calls.at(-1).arguments, ["cloudflare_setup_inbox_failed", {
      stage: "routing", status, cf_code: null, cf_message: message, err_name: name,
    }]);
    assert.doesNotMatch(JSON.stringify(body), privateData);
  }
});

function setupFixture(t, overrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const file of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync("migrations/" + file, "utf8"));
  }
  let rule;
  let enabled = false;
  let sending = false;
  const writes = [];
  const f = fixture(async (req) => {
    const path = req.method + " " + req.url;
    if (req.method !== "GET") writes.push([path, await req.text()]);
    if (overrides[path]) return overrides[path]();
    switch (path) {
      case "GET " + rest + "/zones?name=example.com&status=active":
        return ok([{ id: "z1", name: "example.com", status: "active" }]);
      case "GET " + route: return ok({ enabled, name: "example.com" });
      case "POST " + route + "/dns": enabled = true; return ok({ enabled });
      case "GET " + route + "/rules?per_page=50":
        return ok([{ matchers: [{ type: "all" }] }, ...(rule ? [rule] : [])]);
      case "POST " + route + "/rules": rule = workerRule; return ok(rule);
      case "GET " + senders: return ok(sending ? [sender] : []);
      case "POST " + senders: sending = true; return ok(sender);
      case "GET " + senderDns + "/status": return ok({ status: "unconfigured" });
      case "POST " + senderDns: return ok({ status: "unconfigured" });
      default: return fail(404);
    }
  });
  f.data.set(key, connection);
  f.env.DB = {
    prepare(sql) {
      return { bind: (...values) => () => ({ results: sqlite.prepare(sql).all(...values) }) };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map((run) => run());
        sqlite.exec("COMMIT");
        return result;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { ...f, sqlite, writes, setup: (body = input) => f.post("/setup-inbox", body) };
}

test("setup validates inputs before any provider call or database write", async (t) => {
  const f = setupFixture(t);
  for (const body of [null, {}, ...["", "a", "a..com", "-a.com", "https://example.com", 1].map(domain => ({ ...input, domain })),
    ...["", ".hi", "hi..there", "to@", "a".repeat(65), {}].map(local_part => ({ ...input, local_part })),
    { ...input, zone_id: "../user" }]) {
    assert.equal((await f.setup(body)).status, 400);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM domains").get().n, 0);
});

test("root routing uses an empty POST when the zone name is missing or differs only in case", async (t) => {
  for (const name of [undefined, "EXAMPLE.com"]) {
    const f = setupFixture(t, { ["GET " + route]: () => ok({ enabled: false, name }) });
    assert.equal((await f.setup()).status, 200);
    assert.deepEqual(f.writes[0], ["POST " + route + "/dns", ""]);
  }
});

test("enables routing, creates one literal rule, adds sending and registers idempotently", async (t) => {
  const f = setupFixture(t);
  f.sqlite.exec("INSERT INTO domains (name) VALUES ('example.com')");
  const res = await f.setup();
  assert.equal(res.status, 200);
  const { domain, mailbox, steps } = await res.json();
  assert.equal(domain.status, "active");
  assert.equal(domain.inbox_count, 1);
  assert.equal(mailbox.address, "support@example.com");
  assert.equal(steps.routing.status, "enabled");
  assert.equal(steps.rule.status, "created");
  assert.equal(steps.sending.status, "enabled_pending_dns");
  assert.equal(steps.registration.status, "registered");
  assert.deepEqual(f.writes.map(([path, body]) => [path, body && JSON.parse(body)]), [
    ["POST " + route + "/dns", ""],
    ["POST " + route + "/rules", workerRule],
    ["POST " + senders, { name: "example.com" }],
    ["POST " + senderDns, ""],
  ]);
  const dns = f.calls.find((r) => r.method === "POST" && r.url === route + "/dns");
  assert.equal(dns.body, null);
  assert.equal(dns.headers.has("content-type"), false);
  f.sqlite.exec("UPDATE mailboxes SET agent_mode = 'draft'");
  const second = await (await f.setup({ ...input, zone_id: "z1" })).json();
  assert.equal(second.mailbox.id, mailbox.id);
  assert.equal(second.mailbox.agent_mode, "draft");
  assert.deepEqual(second.domain, domain);
  assert.equal(second.steps.rule.status, "already_configured");
  assert.equal(f.writes.length, 5);
  assert.equal(f.writes[4][0], "POST " + senderDns);
  assert.equal(f.calls.filter((r) => r.url.includes("?name=")).length, 1);
});

const ready = {
  ["GET " + route]: () => ok({ enabled: true }),
  ["GET " + senders]: () => ok([{ ...sender, name: "EXAMPLE.COM" }]),
  ["GET " + senderDns + "/status"]: () => ok({ status: "ready", errors: [] }),
};

test("paginated mixed-case match honors the configured Worker and ready DNS", async (t) => {
  const f = setupFixture(t, {
    ...ready,
    ["GET " + route + "/rules?per_page=50"]: () => ok([], { total_pages: 2 }),
    ["GET " + route + "/rules?per_page=50&page=2"]: () => ok([{
      ...workerRule, matchers: [{ type: "literal", field: "to", value: "SUPPORT@example.com" }],
      actions: [{ type: "worker", value: ["custom"] }],
    }]),
  });
  f.env.CLOUDFLARE_WORKER_NAME = "custom";
  const body = await (await f.setup()).json();
  assert.equal(body.steps.rule.status, "already_configured");
  assert.equal(body.steps.sending.status, "ready");
  assert.equal(body.mailbox.address, "support@example.com");
  assert.deepEqual(f.writes, []);
});

test("forward, disabled and other Worker rules require confirmation before replacement or registration", async (t) => {
  for (const [fields, detail] of [
    [{ actions: [{ type: "forward", value: ["private@example.com"] }] }, "Forwards mail to private@example.com."],
    [{ enabled: false }, "Rule is currently disabled."],
    [{ actions: [{ type: "worker", value: ["another"] }] }, "Points to worker another."],
  ]) {
    const f = setupFixture(t, {
      ...ready,
      ["GET " + route + "/rules?per_page=50"]: () => ok([{ ...workerRule, tag: "r1", ...fields }]),
    });
    const res = await f.setup();
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.steps.routing.status, "already_enabled");
    assert.deepEqual(body.steps.rule, { status: "conflict", detail });
    assert.equal(body.steps.sending.status, "skipped");
    assert.equal(body.steps.registration.status, "skipped");
    assert.deepEqual(f.writes, []);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM domains").get().n, 0);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
  }
});

test("a conflict leaves DNS untouched when routing is off", async (t) => {
  const f = setupFixture(t, {
    ["GET " + route + "/rules?per_page=50"]: () => ok([{ ...workerRule, tag: "r1", enabled: false }]),
  });
  assert.equal((await f.setup()).status, 409);
  assert.deepEqual(f.writes, []);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM domains").get().n, 0);
});

test("only boolean true can authorize replacing an existing rule", async (t) => {
  const f = setupFixture(t, {
    ...ready,
    ["GET " + route + "/rules?per_page=50"]: () => ok([{ ...workerRule, tag: "r1", enabled: false }]),
  });
  for (const replace_existing_rule of [false, "true", 1, null, {}, [true]]) {
    const res = await f.setup({ ...input, replace_existing_rule });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).steps.rule.status, "conflict");
  }
  assert.deepEqual(f.writes, []);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
});

test("confirmation replaces only the exact rule by tag, then checks sending and registers", async (t) => {
  const f = setupFixture(t, {
    ...ready,
    ["GET " + route + "/rules?per_page=50"]: () => ok([
      { tag: "catch_all", matchers: [{ type: "all" }] },
      { tag: "other", matchers: [{ type: "literal", field: "to", value: "other@example.com" }] },
    ], { total_pages: 2 }),
    ["GET " + route + "/rules?per_page=50&page=2"]: () => ok([{
      tag: "r1", id: "ignored", enabled: true,
      matchers: [{ type: "literal", field: "to", value: "Support@EXAMPLE.com" }],
      actions: [{ type: "forward", value: ["private@example.com"] }],
    }]),
    ["PUT " + route + "/rules/r1"]: () => ok(workerRule),
  });
  const res = await f.setup({ ...input, zone_id: "z1", replace_existing_rule: true });
  assert.equal(res.status, 200);
  assert.deepEqual(f.writes.map(([path, body]) => [path, JSON.parse(body)]), [
    ["PUT " + route + "/rules/r1", workerRule],
  ]);
  const { steps, mailbox } = await res.json();
  assert.deepEqual(steps.rule, {
    status: "replaced", detail: "Replaced existing rule and routed this address to mailroom.",
  });
  assert.equal(steps.sending.status, "ready");
  assert.equal(steps.registration.status, "registered");
  assert.equal(mailbox.address, "support@example.com");
});

test("replacement uses id when tag is absent and does not rewrite a matching Worker", async (t) => {
  let rule = { ...workerRule, id: "r2", enabled: false };
  const f = setupFixture(t, {
    ...ready,
    ["GET " + route + "/rules?per_page=50"]: () => ok([rule]),
    ["PUT " + route + "/rules/r2"]: () => ok(rule = { ...rule, enabled: true }),
  });
  const confirmed = { ...input, replace_existing_rule: true };
  assert.equal((await (await f.setup(confirmed)).json()).steps.rule.status, "replaced");
  assert.equal((await (await f.setup(confirmed)).json()).steps.rule.status, "already_configured");
  assert.deepEqual(f.writes.map(([path]) => path), ["PUT " + route + "/rules/r2"]);
});

test("missing, invalid and reserved rule identifiers fail closed even with confirmation", async (t) => {
  for (const ids of [{}, { tag: "", id: "valid" }, { tag: "../other" }, { id: "catch_all" }]) {
    const f = setupFixture(t, {
      ...ready,
      ["GET " + route + "/rules?per_page=50"]: () => ok([{ ...workerRule, ...ids, enabled: false }]),
    });
    const res = await f.setup({ ...input, replace_existing_rule: true });
    assert.equal(res.status, 502);
    const { steps } = await res.json();
    assert.equal(steps.rule.status, "failed");
    assert.equal(steps.registration.status, "skipped");
    assert.deepEqual(f.writes, []);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
  }
});

test("confirmation cannot replace a rule that also matches other addresses", async (t) => {
  const f = setupFixture(t, {
    ...ready,
    ["GET " + route + "/rules?per_page=50"]: () => ok([{
      ...workerRule, tag: "r1", enabled: false, matchers: [...workerRule.matchers, { type: "all" }],
    }]),
  });
  const res = await f.setup({ ...input, replace_existing_rule: true });
  assert.equal(res.status, 502);
  assert.deepEqual(f.writes, []);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
});

test("failed or disabled rule updates stop before sending and registration", async (t) => {
  for (const update of [() => fail(502), () => ok({ enabled: false }), () => ok({})]) {
    const f = setupFixture(t, {
      ...ready,
      ["GET " + route + "/rules?per_page=50"]: () => ok([{ ...workerRule, tag: "r1", enabled: false }]),
      ["PUT " + route + "/rules/r1"]: update,
    });
    const res = await f.setup({ ...input, replace_existing_rule: true });
    assert.equal(res.status, 502);
    const { steps } = await res.json();
    assert.equal(steps.sending.status, "skipped");
    assert.equal(steps.registration.status, "skipped");
    assert.deepEqual(f.writes.map(([path]) => path), ["PUT " + route + "/rules/r1"]);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
  }
});

test("routing errors fail closed; sending failures and manual DNS fixes still allow registration", async (t) => {
  for (const [path, code, step, status] of [
    ["GET " + route, 500, "routing", "failed"],
    ["GET " + route + "/rules?per_page=50", 500, "rule", "failed"],
    ["POST " + route + "/rules", 400, "rule", "failed"],
    ["POST " + senders, 500, "sending", "failed"],
    ["POST " + senderDns, 409, "sending", "manual_action_required"],
  ]) {
    const f = setupFixture(t, { [path]: () => fail(code) });
    const res = await f.setup();
    const body = await res.json();
    assert.doesNotMatch(JSON.stringify(body), privateData);
    assert.equal(body.steps[step].status, status);
    assert.ok(body.steps[step].detail.length > 5);
    assert.equal(res.status, step === "sending" ? 200 : 502);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, step === "sending" ? 1 : 0);
  }
});

test("a mismatched zone or failed D1 batch cannot leave a partial registration", async (t) => {
  const mismatch = setupFixture(t, { ["GET " + route]: () => ok({ name: "else.example.com", enabled: false }) });
  assert.equal((await mismatch.setup({ ...input, zone_id: "z1" })).status, 400);
  assert.deepEqual(mismatch.writes, []);
  const f = setupFixture(t);
  f.sqlite.exec("CREATE TRIGGER fail BEFORE INSERT ON mailboxes BEGIN SELECT RAISE(ABORT, 'secret-placeholder'); END;");
  const res = await f.setup();
  const body = await res.json();
  assert.equal(body.steps.registration.status, "failed");
  assert.doesNotMatch(JSON.stringify(body), privateData);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM domains").get().n, 0);
});

test("a slow refresh cannot restore a disconnected or replaced connection", async () => {
  for (const next of [null, { ...connection, access_token: "different" }]) {
    const f = fixture((req) => {
      if (req.url !== oauth + "token") return ok([]);
      if (next) f.data.set(key, next);
      else f.data.delete(key);
      return Response.json({ access_token: "late", expires_in: 3600 });
    });
    f.data.set(key, { ...connection, expires_at: Date.now() });
    const res = await f.get("/zones");
    assert.equal(res.status, 401);
    assert.equal(f.writes.length, 0);
    assert.equal(f.data.get(key) ?? null, next);
    assert.equal(f.calls.length, 1);
  }
});

test("sending identifiers from tag work for both zone display and DNS verification", async (t) => {
  const tagged = { tag: "s1", name: "example.com", enabled: true };
  const f = setupFixture(t, {
    ...ready,
    ["GET " + rest + "/zones?status=active&per_page=50&page=1"]: () => ok([{ id: "z1", name: tagged.name }]),
    ["GET " + senders]: () => ok([tagged]),
  });
  const { zones } = await (await f.get("/zones")).json();
  assert.equal(zones[0].sending_subdomain_id, "s1");
  const { steps } = await (await f.setup()).json();
  assert.equal(steps.sending.status, "ready");
});

test("disabled sending and unresolved DNS conflicts tell users what to fix", async (t) => {
  for (const enabled of [false, true]) {
    const f = setupFixture(t, {
      ["GET " + senders]: () => ok([{ ...sender, enabled }]),
      ["GET " + senderDns + "/status"]: () => ok({ status: "misconfigured" }),
      ["POST " + senderDns]: () => ok({ status: "misconfigured", errors: [{ code: "spf.multiple" }] }),
    });
    const { steps } = await (await f.setup()).json();
    assert.equal(steps.sending.status, "manual_action_required");
    assert.equal(steps.registration.status, "registered");
  }
});

test("unconfirmed routing and incomplete rule scans do not grant inbox access", async (t) => {
  for (const [path, result] of [
    ["POST " + route + "/dns", {}],
    ["POST " + route + "/rules", { enabled: false }],
    ["GET " + route + "/rules?per_page=50", null],
  ]) {
    const f = setupFixture(t, { [path]: () => ok(result) });
    const res = await f.setup();
    assert.equal(res.status, 502);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mailboxes").get().n, 0);
  }
});

test("expired tokens without a refresh token and provider 401s prompt reconnection", async () => {
  const f = fixture(() => fail(401));
  f.data.set(key, { ...connection, expires_at: Date.now() - 1, refresh_token: null });
  assert.equal((await f.get("/zones")).status, 401);
  assert.equal(f.calls.length, 0);
  f.data.set(key, connection);
  const res = await f.get("/zones");
  assert.equal(res.status, 401);
  assert.equal((await res.json()).reconnect_required, true);
  assert.equal(f.calls.length, 1);
});
