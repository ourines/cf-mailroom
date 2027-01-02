import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { Hono } from "hono";
import {
  CLOUDFLARE_OAUTH_CALLBACK_PATH, CLOUDFLARE_OAUTH_CLIENT_SCOPES, CLOUDFLARE_OAUTH_SCOPES,
} from "../src/shared/cloudflare-oauth.ts";
import { scopes } from "../src/worker/api/cloudflare-client.ts";
import { createCloudflareApi } from "../src/worker/api/cloudflare.ts";
import {
  buildOAuthClientPayload, buildTokenUrl, inferOrigin, normalizeOrigin,
} from "../scripts/lib/cloudflare-oauth-setup.mjs";
import { putWorkerSecret, runSetup } from "../scripts/setup-cloudflare-oauth.mjs";

const origin = "https://mailroom.example.com";
const account = "a".repeat(32);
const other = "b".repeat(32);
const api = "https://api.cloudflare.com/client/v4/accounts";
const apiToken = crypto.randomUUID();
const client = { client_id: "test-id", client_secret: crypto.randomUUID() };
const groups = [{ key: "account_settings", type: "read" }];
const credentials = [apiToken, client.client_secret];

function assertSafe(output) {
  for (const value of credentials) assert.ok(!String(output).includes(value), "credential disclosed");
}

function fixture({ accounts = [{ id: account, name: "First" }], ...options } = {}) {
  const logs = [], requests = [], writes = [];
  const run = (...args) => runSetup(args, {
    apiToken,
    log: (line) => logs.push(line),
    readConfig: () => ({ routes: [{ custom_domain: true, pattern: "mailroom.example.com" }] }),
    fetcher: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({ success: true, result: init.method === "GET" ? accounts : client });
    },
    putSecret: (...args) => writes.push(args),
    ...options,
  });
  return { run, requests, writes, output: () => logs.join("\n") };
}

test("the running Worker and setup use the same redirect and scopes", async () => {
  assert.equal(CLOUDFLARE_OAUTH_CALLBACK_PATH, "/api/cloudflare/oauth/callback");
  assert.equal(scopes, CLOUDFLARE_OAUTH_SCOPES);
  assert.deepEqual(CLOUDFLARE_OAUTH_CLIENT_SCOPES, scopes.filter((scope) => scope !== "offline_access"));
  const app = new Hono();
  app.route("/api/cloudflare", createCloudflareApi());
  const response = await app.request(origin + "/api/cloudflare/oauth/start", {}, {
    CLOUDFLARE_OAUTH_CLIENT_ID: client.client_id, CLOUDFLARE_OAUTH_CLIENT_SECRET: client.client_secret,
    OAUTH_KV: { put() {} },
  });
  assert.equal(response.status, 302);
  const params = new URL(response.headers.get("location")).searchParams;
  assert.equal(params.get("redirect_uri"), buildOAuthClientPayload({ origin }).redirect_uris[0]);
  assert.equal(params.get("scope"), CLOUDFLARE_OAUTH_SCOPES.join(" "));
});

test("registers a confidential client with exactly the API scopes and Basic authentication", () => {
  assert.deepEqual(buildOAuthClientPayload({ origin: origin + "/", name: "My app" }), {
    client_name: "My app",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    redirect_uris: [origin + "/api/cloudflare/oauth/callback"],
    token_endpoint_auth_method: "client_secret_basic",
    scopes: [
      "user-details.read", "zone.read", "zone-settings.read", "zone-settings.write", "dns.read",
      "dns.write", "email-routing-rule.read", "email-routing-rule.write", "email-sending.read", "email-sending.write",
    ],
  });
});

test("the account token template encodes JSON and name and only adds a supplied edit group", async () => {
  const prefix = "https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=";
  assert.equal(buildTokenUrl({ name: "A & B" }),
    prefix + encodeURIComponent(JSON.stringify(groups)) + "&name=A%20%26%20B");
  const f = fixture();
  await f.run("--print-token-url", "--permission-group-id", " group+id ", "--name", "A & B");
  const url = new URL(f.output().match(/https:\/\/dash\.cloudflare\.com\/\S+/)[0]);
  assert.deepEqual(JSON.parse(url.searchParams.get("permissionGroupKeys")), [...groups, { key: "group+id", type: "edit" }]);
  assert.equal(url.searchParams.get("name"), "A & B");
  assertSafe(f.output());
  await assert.rejects(f.run("--print-token-url", "--permission-group-id", "  "), /permission-group-id/);
  assert.equal(f.requests.length, 0);
});

test("origin accepts only a bare HTTPS origin or local HTTP and normalizes it", () => {
  assert.equal(normalizeOrigin("https://MAILROOM.example.com:443/"), origin);
  assert.equal(normalizeOrigin("http://localhost:5173/"), "http://localhost:5173");
  assert.equal(normalizeOrigin("http://127.0.0.1"), "http://127.0.0.1");
  for (const invalid of ["", "example.com", "http://example.com", "ftp://example.com", "https:example.com",
    "https://user@example.com", "https://user:" + apiToken + "@example.com", "https://@example.com", "http://localhost.example.com",
    "https://%2A.example.com", "https://.example.com", origin + "/path", origin + "/../", origin + "?", origin + "?a=b", origin + "#x", origin + "/#"]) {
    assert.throws(() => normalizeOrigin(invalid), /origin/i, invalid);
  }
});

test("infer only a unique custom domain, otherwise require or prompt for --origin", async () => {
  const route = { custom_domain: true, pattern: "mailroom.example.com" };
  assert.equal(inferOrigin(["example.com/*", route, { pattern: "other.example.com" }]), origin);
  assert.equal(inferOrigin([route, route]), origin);
  for (const routes of [[], ["example.com/*"], [{ ...route, pattern: "*.example.com" }],
    [route, { ...route, pattern: "other.example.com" }]]) {
    assert.equal(inferOrigin(routes), undefined);
  }
  const f = fixture({ readConfig: () => ({}) });
  await assert.rejects(f.run(), /--origin/);
  assert.equal(f.requests.length, 0);
  const tty = fixture({ readConfig: () => ({}), ask: async () => origin });
  await tty.run("--dry-run");
  assert.deepEqual(JSON.parse(tty.output()).payload.redirect_uris, [origin + CLOUDFLARE_OAUTH_CALLBACK_PATH]);
});

test("dry-run works without a token, skips discovery, POST and secrets even with --write-secrets", async () => {
  for (const token of [undefined, apiToken]) {
    const f = fixture({ apiToken: token });
    await f.run("--dry-run", "--write-secrets");
    assert.deepEqual(JSON.parse(f.output()), {
      method: "POST", url: api + "/<account_id>/oauth_clients", payload: buildOAuthClientPayload({ origin }),
    });
    assert.equal(JSON.parse(f.output()).payload.client_name, "cf-mailroom");
    assertSafe(f.output());
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.writes, []);
  }
});

test("explicit account and token skip discovery and override the environment", async () => {
  const f = fixture({ apiToken: "unused", readConfig: () => assert.fail("unnecessary config read") });
  await f.run("--origin", origin, "--account-id", account, "--name", "My app", "--token", apiToken, "--no-write-secrets");
  assert.equal(f.requests.length, 1);
  const [request] = f.requests;
  assert.equal(request.url, api + "/" + account + "/oauth_clients");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("Authorization"), "Bearer " + apiToken);
  assert.equal(request.headers.get("Content-Type"), "application/json");
  assert.deepEqual(await request.json(), buildOAuthClientPayload({ origin, name: "My app" }));
  assert.deepEqual(f.writes, []);
  assert.match(f.output(), /client_id.*test-id/);
  assert.match(f.output(), /client_secret.*withheld/i);
  assert.match(f.output(), /--write-secrets/);
  assertSafe(f.output());
});

test("invalid options fail before side effects", async () => {
  const f = fixture();
  for (const args of [["--account-id", "wrong"], ["--account-id", "z".repeat(32)], ["--origin", ""],
    ["--name", " "], ["--write-secrets", "--no-write-secrets"], ["--permission-group-id", ""]]) {
    await assert.rejects(f.run(...args));
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});

test("a conflicting Wrangler account stops before creating a client or deploying either secret", async () => {
  const f = fixture({ readConfig: () => ({ account_id: other }) });
  await assert.rejects(f.run("--origin", origin, "--account-id", account, "--write-secrets"), /wrangler\.jsonc.*account/i);
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});

test("single account discovery and --write-secrets send both values only via Wrangler stdin", async () => {
  const f = fixture();
  await f.run("--write-secrets");
  assert.deepEqual(f.requests.map((r) => [r.method, r.url]), [
    ["GET", api], ["POST", api + "/" + account + "/oauth_clients"],
  ]);
  assert.equal(f.requests[0].headers.get("Authorization"), "Bearer " + apiToken);
  assert.deepEqual(f.writes, [
    ["CLOUDFLARE_OAUTH_CLIENT_ID", client.client_id, account],
    ["CLOUDFLARE_OAUTH_CLIENT_SECRET", client.client_secret, account],
  ]);
  for (const [key, value, id] of f.writes) {
    assert.ok(f.output().includes(key));
    let called = false;
    putWorkerSecret(key, value, id, (command, args, options) => {
      called = true;
      assert.equal(command, process.execPath);
      assert.match(args[0], /wrangler[/\\]bin[/\\]wrangler\.js$/);
      assert.deepEqual(args.slice(1), ["secret", "put", key, "--config", "wrangler.jsonc"]);
      assert.equal(options.input, value);
      assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, account);
      assert.equal(options.env.CLOUDFLARE_API_TOKEN, undefined);
      assert.equal(options.env.WRANGLER_WRITE_LOGS, "false");
      assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
      return { status: 0 };
    });
    assert.ok(called);
  }
  assertSafe(f.output());
});

test("multiple accounts require an explicit selection, and interactive secret writes require consent", async () => {
  const accounts = [{ id: account, name: "First" }, { id: other, name: "Second" }];
  const f = fixture({ accounts });
  await assert.rejects(f.run(), /--account-id/);
  for (const value of ["First", account, "Second", other]) assert.ok(f.output().includes(value));
  assert.equal(f.requests.length, 1);
  for (const answer of ["yes", "n", ""]) {
    const answers = ["2", answer];
    const tty = fixture({ accounts, ask: async () => answers.shift() });
    await tty.run();
    assert.equal(tty.requests[1].url, api + "/" + other + "/oauth_clients");
    assert.equal(answers.length, 0);
    assert.equal(tty.writes.length, answer === "yes" ? 2 : 0);
    if (!tty.writes.length) assert.match(tty.output(), /withheld/);
    assertSafe(tty.output());
  }
  await assert.rejects(fixture({ accounts, ask: async () => "3" }).run(), /account/i);
  await assert.rejects(fixture({ accounts: [] }).run(), /account/i);
  const headless = fixture();
  await headless.run();
  assert.equal(headless.writes.length, 0);
  assert.match(headless.output(), /withheld/);
});

test("never auto-select the first account when the API has more pages", async () => {
  const urls = [];
  const f = fixture({ fetcher: async (url) => {
    urls.push(url);
    const second = urls.length === 2;
    return Response.json({
      success: true, result: [{ id: second ? other : account, name: second ? "Second" : "First" }],
      result_info: { page: urls.length, total_pages: 2 },
    });
  } });
  await assert.rejects(f.run(), /--account-id/);
  assert.deepEqual(urls, [api, api + "?page=2"]);
  assert.ok(f.output().includes(other));
});

test("HTTP, API, transport and malformed credential failures expose no provider data", async () => {
  const raw = "Authorization: Bearer " + credentials.join(" ");
  for (const [fetcher, message] of [
    ...[401, 403].map((status) => [async () => new Response(raw, { status }), /Account → OAuth Client → Edit.*OAuth Client Write/]),
    [async () => Response.json({ errors: [{ message: raw }], success: false }), /API/],
    [async () => new Response(raw, { status: 500 }), /500/],
    [async () => new Response(raw), /JSON/],
    [async () => { throw new Error(raw); }, /request/i],
    [async () => Response.json({ success: true, result: { client_secret: client.client_secret } }), /client_id/],
    [async () => Response.json({ success: true, result: { client_id: client.client_id } }), /client_secret/],
    [async () => Response.json({ success: true, result: { ...client, client_secret: " " } }), /client_secret/],
  ]) {
    const f = fixture({ fetcher });
    await assert.rejects(f.run("--account-id", account, "--write-secrets"), (error) => {
      assert.match(error.message, message);
      assertSafe(error.stack);
      return true;
    });
    assertSafe(f.output());
    assert.equal(f.writes.length, 0);
  }
});

test("redact reflected credentials from output and never forward a failed secret writer's error", async () => {
  const f = fixture({ putSecret: (key, value) => {
    if (key.endsWith("SECRET")) throw new Error(value + apiToken);
  } });
  await assert.rejects(f.run("--write-secrets"), (error) => {
    assert.match(error.message, /CLOUDFLARE_OAUTH_CLIENT_SECRET/);
    assertSafe(error.stack);
    return true;
  });
  assertSafe(f.output());
  const preview = fixture();
  await preview.run("--dry-run", "--name", apiToken);
  assertSafe(preview.output());
  const reflected = fixture({ fetcher: async () => Response.json({
    success: true, result: { ...client, client_id: apiToken + client.client_secret },
  }) });
  await reflected.run("--account-id", account);
  assertSafe(reflected.output());
});

test("real Node entry point handles instructions, help, dry-run and errors without echoing credentials", () => {
  function cli(args, token = "", mock = "") {
    const preload = mock ? ["--import", "data:text/javascript," + encodeURIComponent(mock)] : [];
    const result = spawnSync(process.execPath, [...preload, "scripts/setup-cloudflare-oauth.mjs", ...args], {
      encoding: "utf8", env: { ...process.env, CLOUDFLARE_API_TOKEN: token },
    });
    assertSafe(result.stdout + result.stderr);
    return result;
  }
  const instructions = cli([]);
  assert.equal(instructions.status, 0);
  assert.match(instructions.stdout, /https:\/\/dash\.cloudflare\.com\/\?to=\/:account\/api-tokens/);
  assert.match(instructions.stdout, /Account → OAuth Client → Edit.*OAuth Client Write/);
  assert.match(instructions.stdout, /revoke/i);
  assert.match(cli(["--help"]).stdout, /--dry-run/);
  const preview = cli(["--dry-run", "--origin", origin, "--account-id", account], apiToken);
  assert.equal(preview.status, 0);
  assert.equal(preview.stderr, "");
  assert.equal(JSON.parse(preview.stdout).url, api + "/" + account + "/oauth_clients");
  assert.equal(cli(["--bad-" + apiToken]).status, 1);
  const denied = cli(["--origin", origin], apiToken,
    'globalThis.fetch = async () => new Response(process.env.CLOUDFLARE_API_TOKEN, {status: 403})');
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /OAuth Client Write/);
  const created = cli(["--origin", origin, "--account-id", account, "--no-write-secrets"], apiToken,
    'globalThis.fetch = async () => Response.json(' + JSON.stringify({ success: true, result: client }) + ')');
  assert.equal(created.status, 0);
  assert.match(created.stdout, /withheld/);
});
