import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  buildOAuthClientPayload, buildTokenUrl, inferOrigin, parseOptions, SetupError, validateAccountId,
} from "./lib/cloudflare-oauth-setup.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const accountsUrl = "https://api.cloudflare.com/client/v4/accounts";
const permission = "Account → OAuth Client → Edit (OAuth Client Write)";
const usage = `Usage: npm run setup:cloudflare-oauth -- [options]
  --print-token-url           Print the temporary token template and exit
  --permission-group-id <id>  Preselect the OAuth edit group in the template
  --origin <url>              App origin (defaults to a unique custom domain)
  --account-id <id>           Account ID (defaults to account discovery)
  --name <name>               OAuth client name (default: cf-mailroom)
  --token <token>             API token (prefer CLOUDFLARE_API_TOKEN)
  --dry-run                   Preview the request offline
  --write-secrets             Update and deploy Worker secrets via Wrangler
  --no-write-secrets          Create the client without saving its secret
  --help                      Show this help`;

function readWorkerConfig() {
  const ts = require("typescript");
  const file = join(root, "wrangler.jsonc");
  try {
    const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, "utf8"));
    if (!error) return config;
  } catch (error) {
    if (error.code !== "ENOENT") throw new SetupError("Cannot read wrangler.jsonc.");
  }
}

export function putWorkerSecret(key, value, accountId, run = spawnSync) {
  const cli = join(dirname(require.resolve("wrangler/package.json")), "bin/wrangler.js");
  // Use Wrangler's own login. The temporary registration token cannot edit Workers.
  const env = {
    ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId,
    WRANGLER_WRITE_LOGS: "false", WRANGLER_SEND_ERROR_REPORTS: "false",
  };
  delete env.CLOUDFLARE_API_TOKEN;
  const result = run(process.execPath, [cli, "secret", "put", key, "--config", "wrangler.jsonc"], {
    cwd: root, input: value, stdio: ["pipe", "ignore", "ignore"], env,
  });
  if (result.status !== 0) throw new SetupError("Wrangler secret put failed.");
}

async function request(fetcher, token, url, payload) {
  let response;
  try {
    response = await fetcher(url, {
      method: payload ? "POST" : "GET",
      redirect: "error",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new SetupError("Cloudflare API request failed. Check your network connection.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new SetupError(`Cloudflare denied the request (${response.status}). Check the token has ${permission} and Account Settings Read for discovery.`);
  }
  if (!response.ok) throw new SetupError(`Cloudflare API request failed (HTTP ${response.status}).`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new SetupError("Cloudflare API returned invalid JSON.");
  }
  if (data?.success !== true) throw new SetupError("Cloudflare API reported an unsuccessful request.");
  return data;
}

async function selectAccount(fetcher, token, log, ask) {
  const accounts = [];
  for (let page = 1; ; page++) {
    const url = page === 1 ? accountsUrl : accountsUrl + "?page=" + page;
    const { result, result_info: info } = await request(fetcher, token, url);
    if (!Array.isArray(result) || !result.length) throw new SetupError("No accounts found. Check the token or pass --account-id.");
    for (const entry of result) {
      validateAccountId(entry?.id);
      accounts.push(entry);
    }
    if (!(page < info?.total_pages || accounts.length < info?.total_count)) break;
  }
  if (accounts.length === 1) return accounts[0].id;
  accounts.forEach(({ name, id }, index) => log(`${index + 1}. ${JSON.stringify(name)} (${id})`));
  if (!ask) throw new SetupError("Multiple accounts found. Pass --account-id to select one.");
  const choice = await ask("Select an account by number: ");
  const selected = accounts[Number(choice) - 1];
  if (!selected) throw new SetupError("Invalid account selection. Pass --account-id to select one.");
  return selected.id;
}

export async function runSetup(args, {
  apiToken, fetcher = fetch, readConfig = readWorkerConfig, ask, log = console.log, putSecret = putWorkerSecret,
} = {}) {
  const options = parseOptions(args);
  if (options.help) return log(usage);
  const token = (options.token ?? apiToken)?.trim();
  const print = (line) => log(token ? line.replaceAll(token, "[redacted]") : line);
  const name = options.name.trim();
  if (options["print-token-url"] || (!token && !options["dry-run"])) {
    print(buildTokenUrl({ name, permissionGroupId: options["permission-group-id"] }));
    print(`Open the link, add ${permission} if missing, and create a temporary token.
Sign in with Wrangler separately. Set CLOUDFLARE_API_TOKEN in your shell, then run with your own origin:
npm run setup:cloudflare-oauth -- --origin https://mailroom.example.com --write-secrets
Revoke the temporary token afterward.`);
    return;
  }

  let config = options.origin === undefined ? readConfig() : undefined;
  const origin = options.origin ?? inferOrigin(config?.routes) ?? await ask?.("Mailroom origin: ");
  const payload = buildOAuthClientPayload({ origin, name });
  let id = options["account-id"];
  if (options["dry-run"]) {
    const url = accountsUrl + "/" + (id ?? "<account_id>") + "/oauth_clients";
    print(JSON.stringify({ method: "POST", url, payload }, null, 2));
    return;
  }

  id ??= await selectAccount(fetcher, token, print, ask);
  const write = options["write-secrets"] || (!options["no-write-secrets"] && ask &&
    /^y(es)?$/i.test((await ask("Write both secrets and deploy the Worker with Wrangler? [y/N] ")).trim()));
  if (write) {
    // Wrangler gives account_id in the config precedence over CLOUDFLARE_ACCOUNT_ID.
    config ??= readConfig();
    if (!config) throw new SetupError("Check wrangler.jsonc before writing Worker secrets.");
    if (config.account_id && config.account_id.toLowerCase() !== id.toLowerCase()) {
      throw new SetupError("wrangler.jsonc targets a different account. Check --account-id before writing secrets.");
    }
  }

  const { result } = await request(fetcher, token, accountsUrl + "/" + id + "/oauth_clients", payload);
  for (const key of ["client_id", "client_secret"]) {
    if (typeof result?.[key] !== "string" || !result[key].trim()) {
      throw new SetupError("Cloudflare API response is missing " + key + ".");
    }
  }
  const { client_id, client_secret } = result;
  print("Created OAuth client. client_id: " + client_id.replaceAll(client_secret, "[redacted]"));
  if (!write) {
    print("The client_secret was intentionally withheld from terminal output. Re-run with --write-secrets to create a new client or rotate the secret in the Cloudflare dashboard.");
    return;
  }
  for (const [key, value] of [
    ["CLOUDFLARE_OAUTH_CLIENT_ID", client_id],
    ["CLOUDFLARE_OAUTH_CLIENT_SECRET", client_secret],
  ]) {
    try {
      await putSecret(key, value, id);
    } catch {
      throw new SetupError(`Could not write ${key}. Check Wrangler login and Worker permissions, then rotate the client secret in the dashboard.`);
    }
    print("Wrote Worker secret " + key + ".");
  }
  print("Revoke the temporary API token now.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let terminal;
  try {
    const ask = process.stdin.isTTY && process.stdout.isTTY ? (question) => {
      terminal ??= createInterface({ input: process.stdin, output: process.stdout });
      return terminal.question(question);
    } : undefined;
    await runSetup(process.argv.slice(2), { apiToken: process.env.CLOUDFLARE_API_TOKEN, ask });
  } catch (error) {
    console.error(error instanceof SetupError ? error.message : "OAuth setup failed. Check your configuration.");
    process.exitCode = 1;
  } finally {
    terminal?.close();
  }
}
